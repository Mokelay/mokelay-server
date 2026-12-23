"""Regenerate Messenger group governance, without publishing."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
assets = root / 'server/assets/lark'
frags = assets / 'apis/fragment'
schemas = assets / 'contracts/messenger'


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def obj(props, required=None):
    return dict(type='object', properties=props,
                required=list(props) if required is None else required,
                additionalProperties=False)


uuid = dict(type='string', format='uuid')
ident = dict(type='string', pattern='^[1-9][0-9]{0,18}$')
version = dict(type='integer', minimum=1, maximum=9007199254740991)
boolean = dict(type='boolean')
key = dict(type='string', minLength=8, maxLength=128)
digest = dict(type='string', pattern='^[a-f0-9]{64}$')
tx = dict(datasource='Lark', isolationLevel='read committed', retries=0)
conflict = 'IDEMPOTENCY_CONFLICT'
missing = 'RESOURCE_NOT_FOUND'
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
        fn = 'messenger__' + fn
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
                inputs=dict(items=items, fragmentUuid='messenger__'+fragment, params=params, maxItems=limit),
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


def fragment(name, inputs, outputs, nodes, response=None, responses=None, transaction=tx, module='messenger'):
    uid = module + '__' + name
    item = dict(schemaVersion=2, module=module, uuid=uid, fragment=True,
                params=[dict(key=k) if k in ('retention_days','description') else k for k in inputs['properties']], inputSchema=inputs, resultSchema=outputs,
                blocks=graph(nodes))
    if transaction:
        item['transaction'] = transaction
    if responses:
        item['responses'] = responses
    else:
        item['response'] = response
    save(frags / (uid + '.json'), item)


def contract(name, schema):
    save(schemas / (name + '.json'), schema)


def audit(oper, target_id, convo, resource_version):
    return [random('audit_id'), create('audit', 'msg_audit',
            dict(public_id=b('audit_id.value'), tenant_id=tenant, actor_member_id=member,
                 conversation_id=convo, action=oper, request_id=t('traceId'),
                 details=dict(resource_id=target_id, version=resource_version), outcome='success'))]


cid = b('facts.result.conversation.id')
actor = b('facts.result.actor.id')
epoch = b('facts.result.actor.membership_version')

ids = {'memberRemove': 'c7076e75-2706-5084-aad8-a5954b7353c7', 'memberList': '7b1ac68c-e96a-52dc-b38d-73dbd406344d', 'memberRoleUpdate': 'cba69a7d-203d-5e36-b04b-9c4c31860bad', 'groupDissolve': '2b662e76-fba9-59e2-a0ae-0a58302de15c', 'groupLeave': '63dcc8c1-d531-5dd8-b881-b7efb24b4ba5', 'ownerTransfer': '25b986c8-7bd5-5ba3-9aa1-7a23124e8e64'}

ids.update({"groupSettingsGet":"f9a80936-dd4f-5de0-9a50-405336673eda","groupSettingsUpdate":"e355f03e-224d-53f9-b8a3-89c4b7810f3e","groupUpdate":"9707b291-63b7-504c-9f26-c89c8cad841d"})
ids.update({"inviteCreate":"75652e9c-c229-5d62-8fce-05d87bffa162","inviteRevoke":"30c08713-0f4e-5ed9-9a99-e8018d4baf4b","joinApply":"8a2c7e9c-4b11-565c-8083-5be293cc0ce6","joinDecide":"fa62fd5e-c768-59ed-9358-d762399105e2"})
def load(name):
    return json.loads((frags / ('messenger__' + name + '.json')).read_text())


role_error = 'ROLE_FORBIDDEN'
denied = 'FORBIDDEN'
participant = obj(dict(id=uuid,identity=obj(dict(tenant_id=uuid,member_id=uuid,display_name=dict(type='string'))),
   role=dict(enum=['owner','admin','member']),state=dict(const='joined'),history_from_seq=ident,membership_version=version,version=version))
conversation = load('conversation_get')['resultSchema']
mutation = obj(dict(id=uuid,version=version,replayed=boolean))
cursor = dict(type=['string','null'],minLength=1,maxLength=4096)
limit = dict(type='integer',minimum=1,maximum=100)
responses = dict(memberList=obj(dict(items=dict(type='array',items=participant,maxItems=100),next_cursor=cursor)),
   ownerTransfer=conversation, groupDissolve=conversation, memberRoleUpdate=participant,
   memberRemove=mutation, groupLeave=mutation)
settings = load('creation_settings')['resultSchema']
responses.update(groupSettingsGet=settings,groupSettingsUpdate=settings,groupUpdate=conversation)
timestamp=dict(type='string',format='date-time')
invite=obj(dict(id=uuid,state=dict(enum=['active','revoked']),expires_at=timestamp,join_url=dict(type='string',maxLength=2048)),
           ['id','state','expires_at'])
join_request=obj(dict(id=uuid,state=dict(enum=['pending','joined','approved','rejected','expired']),version=version))
invite_token=dict(type='string',minLength=1,maxLength=1536)
responses.update(inviteCreate=invite,inviteRevoke=mutation,joinApply=join_request,joinDecide=join_request)
commands = {}
for operation, uid in ids.items():
    name = ''.join('_' + c.lower() if c.isupper() else c for c in operation)
    listing = operation in ('memberList','groupSettingsGet')
    body = dict(conversation_id=uuid)
    if operation=='memberList':
        body.update(limit=limit,cursor=cursor)
    elif operation not in ('groupLeave','groupSettingsGet'):
        body['expected_version']=version
    if operation in ('memberRemove','memberRoleUpdate'):
        body['participant_id']=uuid
    if operation=='memberRoleUpdate':
        body['role']=dict(enum=['member','admin'])
    if operation=='ownerTransfer':
        body['target_participant_id']=uuid
    if operation=='groupSettingsUpdate':
        body['settings']=settings
    if operation=='groupUpdate':
        body.update(name=dict(type='string',minLength=1,maxLength=100),description=dict(type='string',maxLength=1000))
    if operation=='inviteCreate':
        body=dict(conversation_id=uuid,target_tenant_id=uuid,target_member_id=uuid)
    if operation=='inviteRevoke':
        body=dict(invite_id=uuid)
    if operation=='joinApply':
        body=dict(invite_token=invite_token)
    if operation=='joinDecide':
        body=dict(join_id=uuid,expected_version=version,decision=dict(enum=['approve','reject']))
    header = {} if listing else {'Idempotency-Key':key}
    inputs = obj(dict(header=obj(header),query=obj(body if listing else {}),body=obj({} if listing else body)))
    query = ['conversation_id',dict(key='limit',processors=[proc('default_value',[20,'missing']),as_number]),
             dict(key='cursor',processors=[proc('default_value',[None,'missing'])])]
    if operation=='inviteCreate':
        spec=inputs['properties']['body']
        spec['required']=['conversation_id']
        spec['oneOf']=[dict(maxProperties=1),dict(minProperties=3)]
    if operation=='groupSettingsGet':
        query=['conversation_id']
    if operation=='groupUpdate':
        inputs['properties']['body']['required'].remove('description')
    request = dict(header=list(header),query=query if listing else [],body=[] if listing else [
         dict(key=k,processors=['trim']) if k=='name' else dict(key=k) if k in ('description','target_tenant_id','target_member_id') else k for k in body])
    result = responses[operation]
    params = dict(body=t('request.query')) if listing else dict(body=t('request.body'),key=t('request.header["Idempotency-Key"]'))
    commands[operation] = (name,obj(dict(body=inputs['properties']['query' if listing else 'body'],**({} if listing else dict(key=key)))),result)
    if operation=='inviteCreate':
        commands[operation]=(name,commands[operation][1],obj(dict(value=result)))
    endpoint = dict(schemaVersion=2,module='messenger',uuid=uid,alias=operation,method='GET' if listing else 'POST',
        inputSchema=inputs,resultSchema=result,request=request,blocks=graph([call('command',name,params)]),response=b('command.result.value' if operation=='inviteCreate' else 'command.result'))
    save(assets/'apis'/('messenger_'+name+'.json'),endpoint)
    contract(name.replace('_','-')+'.request',inputs)
    contract(name.replace('_','-')+'.response',result)


def command(operation,nodes,**kwargs):
    fragment(*commands[operation],nodes,transaction={**tx,'retries':3},**kwargs)


# A group's lifecycle is distinct from a participant's membership epoch. CAS
# uses msg_participant.row_version; granting admin never resets unread state.
op = dict(enum=[k for k in ids if k not in ('memberList','groupSettingsGet')])
receipt = obj(dict(operation=op,id=uuid,version=version,resource_id=uuid),['operation','id','version'])
saved = obj(dict(saved=dict(const=True)))
begin_input = obj(dict(operation=op,target_key=uuid,key=key,request_hash=digest))
begin_result = dict(oneOf=[obj(dict(id=ident,state=dict(const='processing'),result=dict(type='null'))),
                           obj(dict(id=ident,state=dict(const='completed'),result=receipt))])
finish_input = obj(dict(id=ident,request_hash=digest,result=receipt))
contract('group-idempotency-result',receipt)
fragment('group_receipt_check',obj(dict(operation=op,target_key=uuid,result=receipt)),saved,[
    check('operation',p('operation',cmp(p('result.operation'))),conflict),
    check('target',p('target_key',cmp(p('result.id'))),conflict)
],dict(saved=True),transaction=None)

ttl = proc('datetime_normalize', dict(offsetSeconds=86400, precision='microsecond'))
bound = dict(**own, operation_id=p('operation'), target_key=p('target_key'), idempotency_key=p('key'))
row = b('row.data.id')
processing = dict(id=row, state='processing', result=None)
fragment('group_idempotency_begin', begin_input, begin_result, [
    clock('created'), random(),
    db('claim', 'upsert', 'msg_idempotency', 'uuid', idField='public_id',
       fields=dict(public_id=b('uuid.value'), **bound, request_hash=p('request_hash'), state='processing',
                   result_json=None, expires_at=b('created.data.at', ttl)),
       conflictFields=list(bound), conflictAction='doNothing'),
    read('row', 'msg_idempotency', 'id public_id row_version request_hash state result_json expires_at', bound, 'update'),
    exists('row', conflict), clock(),
    branch('expired', b('row.data.expires_at', cmp(b('clock.data.at'), 'le', 'datetime')), 'reset', 'created_here'),
    db('reset', 'update', 'msg_idempotency', 'affected', dict(id=row, **own, row_version=b('row.data.row_version')),
       fields=dict(request_hash=p('request_hash'), state='processing', result_json=None,
                   expires_at=b('clock.data.at', ttl), updated_at=b('clock.data.at'), row_version=b('row.data.row_version', inc()))),
    one('reset', nextBlock=None),
    branch('created_here', b('row.data.public_id', cmp(b('uuid.value'))), None, 'same_hash'),
    check('same_hash', b('row.data.request_hash', cmp(p('request_hash'))), conflict),
    check('done', b('row.data.state', cmp('completed')), 'OPERATION_IN_PROGRESS'),
    call('validate', 'group_receipt_check', dict(operation=p('operation'), target_key=p('target_key'), result=b('row.data.result_json')))
], responses=dict(reset_one=processing, created_here_yes=processing,
                  validate=dict(id=row, state='completed', result=b('row.data.result_json'))))

fragment('group_idempotency_finish', finish_input, saved, [
    read('row', 'msg_idempotency', 'id operation_id target_key row_version expires_at',
         dict(id=p('id'), **own, request_hash=p('request_hash'), state='processing'), 'update'),
    exists('row', conflict), clock(),
    check('live', b('row.data.expires_at', cmp(b('clock.data.at'), 'gt', 'datetime')), conflict),
    call('validate', 'group_receipt_check', dict(operation=b('row.data.operation_id'),
                                                   target_key=b('row.data.target_key'), result=p('result'))),
    db('save', 'update', 'msg_idempotency', 'affected',
       dict(id=row, **own, request_hash=p('request_hash'), state='processing', row_version=b('row.data.row_version')),
       fields=dict(state='completed', result_json=p('result'), updated_at=b('clock.data.at'), row_version=b('row.data.row_version', inc()))),
    one('save', conflict)
], dict(saved=True))



public = p('body.conversation_id')
participant_id = p('body.participant_id')
target_id = b('target.data.id')
target_version = b('target.data.row_version',inc())
next_version = b('facts.result.conversation.row_version',inc())
fields = 'id public_id conversation_id identity_tenant_id member_id role state history_from_seq membership_version row_version'


def begin(operation, target, replay, proceed, scoped=True):
    material=dict(body=p('body'))
    if scoped:
        material.update(actor_epoch=epoch)
    return [
        call('hash','mutation_request_hash',dict(request=material)),
        call('receipt','group_idempotency_begin',dict(operation=operation,target_key=target,key=p('key'),request_hash=b('hash.result.hash'))),
        branch('replay',b('receipt.result.state',cmp('completed')),replay,proceed)
    ]


def finish(operation,target,value,**kwargs):
    return call('finish','group_idempotency_finish',dict(id=b('receipt.result.id'),request_hash=b('hash.result.hash'),
        result=dict(operation=operation,id=target,version=value)),**kwargs)


def lock(write=True):
    return [call('facts','personal_write_lock' if write else 'conversation_read_lock',dict(conversation_id=public)),
            check('group',b('facts.result.conversation.kind',cmp('group')))]


def owner_guard():
    return [check('owner',b('facts.result.actor.role',cmp('owner')),role_error),
            check('owner_tenant',b('facts.result.conversation.owner_tenant_id',cmp(tenant)),role_error),
            check('owner_member',b('facts.result.conversation.owner_member_id',cmp(member)),role_error)]


def member_target(target):
    return [read('target','msg_participant',fields,dict(conversation_id=cid,public_id=target,state='joined'),'update'),
            exists('target'),check('non_owner',b('target.data.role',cmp('owner','ne')),role_error)]


def role_change(name,source,role):
    return [
        db(name,'update','msg_participant','affected',dict(id=b(source+'.id'),conversation_id=cid,state='joined',
             role=b(source+'.role'),row_version=b(source+'.row_version')),
             fields=dict(role=role,row_version=b(source+'.row_version',inc()),updated_at=b('clock.data.at'))),one(name)
    ]


def label(name,kind,conversation_id,target_id):
    return step(name,'executeFragment',dict(fragmentUuid='organization__messenger_'+kind,params={},
                readScope=dict(fragmentUuid='messenger__conversation_subject',params=dict(
                  conversation_id=conversation_id,participant_id=target_id))),'result')


fragment('group_participant',obj(dict(conversation_id=uuid,conversation_pk=ident,participant_id=ident)),participant,[
    read('member','msg_participant',fields,dict(conversation_id=p('conversation_pk'),id=p('participant_id'),state='joined'),'share'),
    exists('member'),label('label','participant_label',p('conversation_id'),p('participant_id'))
],dict(id=b('member.data.public_id'),identity=b('label.result'),role=b('member.data.role'),state=b('member.data.state'),
       history_from_seq=b('member.data.history_from_seq'),membership_version=b('member.data.membership_version',as_number),
       version=b('member.data.row_version',as_number)))

# A page cursor can never move between groups or across membership changes.
for template, destination in [('alert_cursor_open','group_cursor_open'),('alert_cursor_seal','group_cursor_seal')]:
    value=load(template)
    value['uuid']='messenger__'+destination
    properties=value['inputSchema']['properties']
    properties.pop('feed')
    properties.pop('kind')
    properties.update(conversation_id=uuid,membership_version=ident,member_set_version=ident)
    value['inputSchema']['required']=list(properties)
    value['params']=list(properties)
    for block in value['blocks']:
        if block.get('functionName')=='secretCrypto':
            block['inputs']['aad']['template']='messenger.memberList.v1:{{identity.tenantPublicId}}:{{identity.memberPublicId}}:{{identity.accountPublicId}}:{{identity.sessionPublicId}}:{{params.conversation_id}}:{{params.membership_version}}:{{params.member_set_version}}:{{params.limit}}'
    save(frags/(value['uuid']+'.json'),value)
page = db('page','page','msg_participant',None,fields=['id'],conditions=[
         *cond(dict(conversation_id=cid,state='joined')),dict(group=False,fieldName='id',conditionType='LT',fieldValue=b('cursor.result.before'))],
         orderBy=[dict(fieldName='id',direction='DESC')],page=1,pageSize=p('body.limit'))
page['outputs']=['datas','hasNextPage']
scope=dict(conversation_id=public,membership_version=epoch,member_set_version=b('facts.result.conversation.member_set_version'),
           limit=p('body.limit'),at=b('clock.data.at'))
command('memberList',[
    *lock(False),clock(),call('cursor','group_cursor_open',dict(query=p('body'),**scope)),page,
    loop('members',b('page.datas'),'group_participant',dict(conversation_id=public,conversation_pk=cid,
         participant_id=t('iteration.item.id')),100,'more'),
    branch('more',b('page.hasNextPage'),'next',None),
    call('next','group_cursor_seal',dict(**scope,rows=b('page.datas',proc('array_slice',[b('page.datas.length',proc('integer_add',-1)),1]))))
],responses=dict(more_no=dict(items=b('members.results'),next_cursor=None),
                 next=dict(items=b('members.results'),next_cursor=b('next.result.cursor'))))


def event(name,resource,payload):
    return call('event','append_event',dict(conversation_id=cid,event_type=name,resource_version=resource,payload=payload))


expected = p('body.expected_version')
role = p('body.role')
command('memberRoleUpdate',[
    *lock(),*owner_guard(),*member_target(participant_id),
    *begin('memberRoleUpdate',participant_id,'project','current'),
    check('current',b('target.data.row_version',cmp(expected,'eq','integer')),cas),
    branch('same',b('target.data.role',cmp(role)),'noop','clock'),
    call('noop','group_idempotency_finish',dict(id=b('receipt.result.id'),request_hash=b('hash.result.hash'),
        result=dict(operation='memberRoleUpdate',id=participant_id,version=b('target.data.row_version',as_number))),nextBlock='project'),
    clock(),*role_change('change','target.data',role),
    event('member.changed',target_version,dict(participant_id=participant_id,membership_version=b('target.data.membership_version'),
               state='joined',reason='role_updated',role=role)),
    *audit('memberRoleUpdate',participant_id,cid,target_version),
    finish('memberRoleUpdate',participant_id,b('target.data.row_version',inc(),as_number)),
    call('project','group_participant',dict(conversation_id=public,conversation_pk=cid,participant_id=target_id))
],response=b('project.result'))

# The outgoing owner may still replay an authorized reference after transfer.
# The regular conversation projection always revalidates the actor.
command('ownerTransfer',[
    *lock(),*begin('ownerTransfer',public,'project','owner'),*owner_guard(),
    check('current',b('facts.result.conversation.row_version',cmp(expected,'eq','integer')),cas),
    *member_target(p('body.target_participant_id')),
    check('local',b('target.data.identity_tenant_id',cmp(tenant)),denied),
    label('valid','subject_facts',public,target_id),
    clock(),*role_change('demote','facts.result.actor','member'),*role_change('promote','target.data','owner'),
    db('transfer','update','msg_conversation','affected',dict(id=cid,owner_tenant_id=tenant,owner_member_id=member,
       status='active',row_version=b('facts.result.conversation.row_version')),
       fields=dict(owner_member_id=b('target.data.member_id'),updated_at=b('clock.data.at'))),one('transfer'),
    event('group.owner_transferred',next_version,dict(previous_participant_id=b('facts.result.actor.public_id'),
          participant_id=p('body.target_participant_id'))),
    *audit('ownerTransfer',public,cid,next_version),
    finish('ownerTransfer',public,b('facts.result.conversation.row_version',inc(),as_number)),
    call('project','conversation_get',dict(conversation_id=public))
],response=b('project.result'))

# Dissolution preserves historical visibility but makes every open invitation
# unusable. The conversation lock serializes the state transition with join.
command('groupDissolve',[
    call('session','auth__messenger_session'),
    *begin('groupDissolve',public,'project','facts',False),*lock(),*owner_guard(),
    branch('normal',b('facts.result.conversation.governance_kind',cmp('normal')),'current','external'),
    check('external',b('facts.result.conversation.governance_kind',cmp('external')),denied),
    check('current',b('facts.result.conversation.row_version',cmp(expected,'eq','integer')),cas),clock(),
    db('dissolve','update','msg_conversation','affected',dict(id=cid,status='active',owner_tenant_id=tenant,owner_member_id=member,
         row_version=b('facts.result.conversation.row_version')),
         fields=dict(status='dissolved',dissolved_at=b('clock.data.at'),updated_at=b('clock.data.at'))),one('dissolve'),
    db('revoke','update','msg_invite','affected',dict(conversation_id=cid,state='active'),
       fields=dict(state='revoked',updated_at=b('clock.data.at')),increments=dict(row_version='1')),
    db('expire','update','msg_join_request','affected',dict(conversation_id=cid,state='pending'),
       fields=dict(state='expired',updated_at=b('clock.data.at'),decided_at=b('clock.data.at')),increments=dict(row_version='1')),
    event('group.dissolved',next_version,dict(conversation_id=public)),
    *audit('groupDissolve',public,cid,next_version),
    finish('groupDissolve',public,b('facts.result.conversation.row_version',inc(),as_number)),
    call('project','conversation_get',dict(conversation_id=public))
],response=b('project.result'))


# Scoped exit: the owner's counter and log advance before closing this epoch;
# all affected rows remain under the same transaction and group row lock.
exit_state=dict(enum=['removed','left'])
owner=load('private_event_owner')
owner['uuid']='messenger__group_exit_owner'
save(frags/'messenger__group_exit_owner.json',owner)
fragment('group_exit_event',obj(dict(conversation=dict(type='object'),participant=dict(type='object'),state=exit_state)),
         obj(dict(id=uuid,seq=ident)),[
    check('remaining',p('conversation.active_member_count',cmp('1','gt','integer')),cas),
    db('advance','update','msg_conversation','affected',dict(id=p('conversation.id'),status='active',
        owner_tenant_id=t('subject.tenantId'),owner_member_id=t('subject.memberId'),row_version=p('conversation.row_version')),
        fields=dict(active_member_count=p('conversation.active_member_count',inc('-1')),
                    member_set_version=p('conversation.member_set_version',inc()))),
    one('advance'),
    call('event','append_event',dict(conversation_id=p('conversation.id'),event_type='member.changed',
        resource_version=p('participant.row_version',inc()),
        payload=dict(participant_id=p('participant.public_id'),state=p('state'),reason=p('state'),
                     membership_version=p('participant.membership_version',inc()))))
],b('event.result'))

proof = obj(dict(conversation_id=ident,participant_id=ident,state=exit_state,event_id=uuid))
fragment('group_exit_subject',proof,obj(dict(tenantId=ident,memberId=ident)),[
    read('target','msg_participant',fields,dict(id=p('participant_id'),conversation_id=p('conversation_id'),state=p('state'))),
    exists('target'),read('event','msg_event','payload resource_version',
            dict(conversation_id=p('conversation_id'),public_id=p('event_id'),event_type='member.changed')),
    exists('event'),check('participant',b('event.data.payload.participant_id',cmp(b('target.data.public_id'))),cas),
    check('epoch',b('event.data.payload.membership_version',cmp(b('target.data.membership_version'))),cas),
    check('state',b('event.data.payload.state',cmp(p('state'))),cas),
    check('version',b('event.data.resource_version',cmp(b('target.data.row_version'))),cas),
    read('actor','msg_participant','id role state',dict(conversation_id=p('conversation_id'),**own)),exists('actor'),
    branch('self',p('state',cmp('left')),'same','manager'),
    check('same',b('actor.data.id',cmp(p('participant_id'))),denied,nextBlock=None),
    check('manager',b('actor.data.state',cmp('joined')),denied),
    check('allowed',b('actor.data.role',cmp('member','ne')),role_error)
],dict(tenantId=b('target.data.identity_tenant_id'),memberId=b('target.data.member_id')))

projection = load('project_membership_source')
projection['uuid']='messenger__group_exit_projection'
for node in projection['blocks']:
    name=node['uuid']
    if name=='checked_conversation':
        node['inputs']['conditions']=[c for c in node['inputs']['conditions'] if c['fieldName'] in ('id','public_id')]
    if name=='checked_participant':
        for c in node['inputs']['conditions']:
            if c['fieldName']=='state':
                c['fieldValue']=p('participant.state')
save(frags/'messenger__group_exit_projection.json',projection)

fragment('group_leave_policy',obj({}),obj(dict(allowed=boolean)),[
    read('policy','msg_policy','department_leave_allowed',dict(tenant_id=t('subject.tenantId'))),
    branch('configured',b('policy.data','not_null'),None,None)
],responses=dict(configured_yes=dict(allowed=b('policy.data.department_leave_allowed','boolean_value')),
                 configured_no=dict(allowed=True)))

for operation in ['memberRemove','groupLeave']:
    leaving = operation=='groupLeave'
    state = 'left' if leaving else 'removed'
    target = public if leaving else participant_id
    group_version=b('facts.result.conversation.row_version',inc(),as_number)
    version_out=group_version if leaving else b('target.data.row_version',inc(),as_number)
    replayed=dict(id=b('receipt.result.result.id'),version=b('receipt.result.result.version'),replayed=True)
    if leaving:
        guard=[
            call('session','auth__messenger_session'),
            *begin(operation,target,None,'facts',False),*lock(),
            check('not_owner',b('facts.result.actor.role',cmp('owner','ne')),role_error),
            check('staff',b('facts.result.conversation.governance_kind',cmp('all_staff','ne')),denied),
            branch('department',b('facts.result.conversation.governance_kind',cmp('department')),'policy','target'),
            step('policy','executeFragment',dict(fragmentUuid='messenger__group_leave_policy',params={},
                 readScope=dict(fragmentUuid='messenger__conversation_subject',
                                params=dict(conversation_id=public,participant_id=actor))),'result'),
            check('permitted',b('policy.result.allowed'),denied),
            *member_target(b('facts.result.actor.public_id'))
        ]
    else:
        guard=[
            *lock(),check('manager',b('facts.result.actor.role',cmp('member','ne')),role_error),
            *begin(operation,target,None,'target'),*member_target(participant_id),
            branch('owner',b('facts.result.actor.role',cmp('owner')),'current','member'),
            check('member',b('target.data.role',cmp('member')),role_error),
            check('current',b('target.data.row_version',cmp(expected,'eq','integer')),cas)
        ]
    command(operation,[
        *guard,
        read('epoch','msg_membership_epoch','id row_version',dict(conversation_id=cid,participant_id=target_id,
            membership_version=b('target.data.membership_version'),valid_to_version=None,left_at=None),'update'),
        exists('epoch',cas),clock(),
        call('event','group_exit_event',dict(conversation=b('facts.result.conversation'),participant=b('target.data'),state=state),
             dict(fragmentUuid='messenger__group_exit_owner',params=dict(conversation_id=cid,membership_version=epoch))),
        db('close','update','msg_membership_epoch','affected',dict(id=b('epoch.data.id'),conversation_id=cid,
            row_version=b('epoch.data.row_version'),valid_to_version=None,left_at=None),
            fields=dict(valid_to_version=b('facts.result.conversation.member_set_version',inc()),
                        left_at=b('clock.data.at'),updated_at=b('clock.data.at'),row_version=b('epoch.data.row_version',inc()))),
        one('close'),
        db('terminate','update','msg_participant','affected',dict(id=target_id,conversation_id=cid,
            row_version=b('target.data.row_version'),state='joined'),
            fields=dict(state=state,role='member',left_at=b('clock.data.at'),updated_at=b('clock.data.at'),
                        membership_version=b('target.data.membership_version',inc()),row_version=target_version)),
        one('terminate'),
        read('updated','msg_participant',fields,dict(id=target_id,conversation_id=cid,state=state)),exists('updated',cas),
        call('project','group_exit_projection',dict(conversation=b('facts.result.conversation'),
             participant=b('updated.data'),event=b('event.result')),
             dict(fragmentUuid='messenger__group_exit_subject',params=dict(
                conversation_id=cid,participant_id=target_id,state=state,event_id=b('event.result.id')))),
        *audit(operation,target,cid,next_version if leaving else target_version),
        finish(operation,target,version_out)
    ],responses=dict(replay_yes=replayed,finish=dict(id=target,version=version_out,replayed=False)))


# Settings are presented with the current conversation CAS version. The
# group's separate description is preserved but never accepted as a setting.
settings_fields = [k for k in settings['properties'] if k not in ('mode','version')]
defaults = load('creation_settings')['response']


def setting(k):
    return b('facts.result.conversation.settings.'+k,proc('default_value',[defaults[k],'missing']))


def current_settings():
    return dict(**{k:setting(k) for k in settings_fields},mode=b('facts.result.conversation.mode'),
                version=b('facts.result.conversation.row_version',as_number))


stored = current_settings()
description = b('facts.result.conversation.settings.description',proc('default_value',['','missing']))
new_description = p('body.description',proc('default_value',[description,'missing']))
command('groupSettingsGet',lock(False),response=stored)
fragment('group_search_policy',obj({}),obj(dict(allowed=boolean)),[
    read('policy','msg_policy','public_group_allowed',dict(tenant_id=t('subject.tenantId'))),
    branch('configured',b('policy.data','not_null'),None,None)
],responses=dict(configured_yes=dict(allowed=b('policy.data.public_group_allowed','boolean_value')),
                 configured_no=dict(allowed=False)))

owner=load('private_event_owner')
owner['uuid']='messenger__group_update_owner'
save(frags/'messenger__group_update_owner.json',owner)
authority=dict(fragmentUuid='messenger__group_update_owner',params=dict(conversation_id=cid,membership_version=epoch))
target = dict(id=p('conversation.id'),status='active',owner_tenant_id=t('subject.tenantId'),
              owner_member_id=t('subject.memberId'),row_version=p('conversation.row_version'))
fragment('group_settings_commit',obj(dict(conversation=dict(type='object'),value=settings,description=dict(type='string',maxLength=1000),
                                        at=dict(type='string',format='date-time'))),saved,[
    db('change','update','msg_conversation','affected',target,fields=dict(mode=p('value.mode'),updated_at=p('at'),
        settings=dict(**{k:p('value.'+k) for k in settings['properties']},description=p('description')))),one('change')
],dict(saved=True))

new_values = dict(**{k:p('body.settings.'+k) for k in [*settings_fields,'mode']},
                  version=b('facts.result.conversation.row_version',inc(),as_number))
command('groupSettingsUpdate',[
    *lock(),check('manager',b('facts.result.actor.role',cmp('member','ne')),denied),
    *begin('groupSettingsUpdate',public,'project','current'),
    check('current',b('facts.result.conversation.row_version',cmp(expected,'eq','integer')),cas),
    check('same_version',p('body.settings.version',cmp(expected)),cas),
    branch('change_search',p('body.settings.searchable',cmp(setting('searchable'),'ne')),'staff','clock'),
    check('staff',b('facts.result.conversation.governance_kind',cmp('all_staff','ne')),denied),
    branch('enable',p('body.settings.searchable'),'owner','clock'),
    read('owner','msg_participant','id',dict(conversation_id=cid,role='owner',state='joined')),exists('owner'),
    step('policy','executeFragment',dict(fragmentUuid='messenger__group_search_policy',params={},
          readScope=dict(fragmentUuid='messenger__conversation_subject',params=dict(conversation_id=public,
                         participant_id=b('owner.data.id')))),'result'),
    check('permitted',b('policy.result.allowed'),denied),
    clock(),call('commit','group_settings_commit',dict(conversation=b('facts.result.conversation'),
               value=new_values,description=description,at=b('clock.data.at')),authority),
    call('event','append_event',dict(conversation_id=cid,event_type='group.settings_updated',
          resource_version=next_version,payload=dict(conversation_id=public)),dict(
          fragmentUuid='messenger__private_event_owner',params=dict(conversation_id=cid,membership_version=epoch))),
    *audit('groupSettingsUpdate',public,cid,next_version),
    finish('groupSettingsUpdate',public,b('facts.result.conversation.row_version',inc(),as_number)),
    call('project','group_settings_get',dict(body=dict(conversation_id=public)))
],response=b('project.result'))

# A rename is a single system message and a single message.created event. The
# owner's row is advanced atomically with the sender's audit and notification.
fragment('group_update_commit',obj(dict(conversation=dict(type='object'),value=settings,
            name=dict(type='string',minLength=1,maxLength=100),description=dict(type='string',maxLength=1000),
            at=dict(type='string',format='date-time'))),saved,[
    db('change','update','msg_conversation','affected',target,fields=dict(name=p('name'),
       next_seq=p('conversation.next_seq',inc()),next_event_seq=p('conversation.next_event_seq',inc()),
       updated_at=p('at'),last_message_at=p('at'),row_version=p('conversation.row_version',inc()),
       settings=dict(**{k:p('value.'+k) for k in settings['properties']},description=p('description')))),one('change')
],dict(saved=True))
summary=dict(template='群资料已更新，群名称为「{{params.body.name}}」。')
content=dict(schema_version=1,blocks=[dict(node_id='notice',type='paragraph',children=[dict(
             node_id='notice_text',type='text',text=summary)])])
recipient_count=b('facts.result.conversation.active_member_count',inc('-1'))
event_seq=b('facts.result.conversation.next_event_seq')
message_seq=b('facts.result.conversation.next_seq')
command('groupUpdate',[
    *lock(),call('permission','pin_permission',dict(policy=setting('edit_info'),role=b('facts.result.actor.role'))),
    *begin('groupUpdate',public,'project','current'),
    check('current',b('facts.result.conversation.row_version',cmp(expected,'eq','integer')),cas),clock(),
    random('message_id'),random('event_id'),random('client_id'),
    call('commit','group_update_commit',dict(conversation=b('facts.result.conversation'),
          value={**stored,'version':b('facts.result.conversation.row_version',inc(),as_number)},
          name=p('body.name'),description=new_description,at=b('clock.data.at')),authority),
    create('system','msg_message',dict(public_id=b('message_id.value'),conversation_id=cid,
          sender_participant_id=actor,client_message_id=b('client_id.value'),request_hash=b('hash.result.hash'),
          seq=message_seq,message_type='system',body_json=content,plain_text=summary,status='active',sent_at=b('clock.data.at'),
          member_set_version=b('facts.result.conversation.member_set_version'),recipient_count=recipient_count,
          created_event_seq=event_seq,content_schema_version=1)),
    read('message','msg_message','id',dict(conversation_id=cid,public_id=b('message_id.value'))),exists('message',cas),
    create('event','msg_event',dict(public_id=b('event_id.value'),conversation_id=cid,message_id=b('message.data.id'),
          event_type='message.created',resource_version='1',event_seq=event_seq,attempts=0,
          payload=dict(conversation_id=public,message_id=b('message_id.value'),message_seq=message_seq,version='1',
             member_set_version=b('facts.result.conversation.member_set_version'),
             recipient_count=b('facts.result.conversation.active_member_count',inc('-1'),as_number)),
          expires_at=b('clock.data.at',proc('datetime_normalize',dict(offsetSeconds=604800,precision='microsecond'))))),
    call('notification','alert_enqueue',dict(conversation_id=cid,event_id=b('event_id.value'),event_seq=event_seq)),
    *audit('groupUpdate',public,cid,next_version),
    finish('groupUpdate',public,b('facts.result.conversation.row_version',inc(),as_number)),
    call('project','conversation_get',dict(conversation_id=public))
],response=b('project.result'))


# The authenticated encrypted route is independent of the MAC used for exact
# lookup. Only MAC bytes are persisted. A replay never returns a second URL.
unavailable='INVITE_UNAVAILABLE'
invite_fields = 'id public_id conversation_id inviter_participant_id target_tenant_id target_member_id state expires_at used_count max_uses row_version'
join_fields = 'id public_id conversation_id invite_id identity_tenant_id member_id state row_version'
invite_id = p('body.invite_id')
token = p('body.invite_token')
route = 'lark.messenger.invite.routing'
lookup = 'lark.messenger.invite.lookup'
aad='messenger.group.invite.v1'
claims=obj(dict(tenantId=ident,memberId=ident,invite_id=uuid,inviter_tenant=uuid,inviter_member=uuid,
                nonce=dict(type='string',pattern='^[A-Za-z0-9_-]{43}$')))
proof_input=obj(dict(token=invite_token))
fragment('invite_claims',claims,obj(dict(value=dict(type='string'))),[],dict(value=t('params','canonical_json')),transaction=None)
opened=step('open','secretCrypto',dict(operation='decrypt',credentialRef=route,aad=aad,data=p('token')))
opened['outputs']=['value','valid']
fragment('invite_proof',proof_input,obj(dict(claims=claims)),[
    opened,check('valid',b('open.valid'),unavailable)
],dict(claims=b('open.value','json_parse',proc('schema_check',claims))))
for name in ('invite_subject','invite_tenant_subject'):
    fragment(name,proof_input,obj(dict(tenantId=ident,memberId=ident)),[
        call('verified','invite_proof',dict(token=p('token')))
    ],dict(tenantId=b('verified.result.claims.tenantId'),memberId=b('verified.result.claims.memberId')))


def hmac(value):
    return step('mac','secretCrypto',dict(operation='hmac',credentialRef=lookup,data=value),'value')


hex_mac=b('mac.value',proc('binary_codec',{'from':'base64url','to':'hex'}))
target_identity=obj(dict(tenant_id=dict(type=['string','null']),member_id=dict(type=['string','null'])))
fragment('invite_target',obj(dict(body=dict(type='object'),actor_id=ident,conversation_id=ident,external_allowed=boolean,
               owner_tenant_id=ident)),target_identity,[
    branch('target',p('body.target_tenant_id',proc('default_value',[None,'missing']),'not_null'),'candidate',None),
    call('candidate','creation_target',dict(target=dict(tenant_id=p('body.target_tenant_id'),member_id=p('body.target_member_id')))),
    read('existing','msg_participant','id',dict(conversation_id=p('conversation_id'),identity_tenant_id=b('candidate.result.tenant_id'),
         member_id=b('candidate.result.member_id'),state='joined')),
    check('new',b('existing.data','not_null',cmp(False)),denied),
    branch('external',b('candidate.result.tenant_id',cmp(p('owner_tenant_id'),'ne')),'allowed',None),
    check('allowed',p('external_allowed'),denied)
],responses=dict(target_no=dict(tenant_id=None,member_id=None),**{k:dict(tenant_id=b('candidate.result.tenant_id'),member_id=b('candidate.result.member_id'))
                    for k in ['external_no','allowed']}))


def reference(operation,target,id_value,v=1):
    return call('finish','group_idempotency_finish',dict(id=b('receipt.result.id'),request_hash=b('hash.result.hash'),
        result=dict(operation=operation,id=target,resource_id=id_value,version=v)))


command('inviteCreate',[
    *lock(),call('permission','pin_permission',dict(policy=setting('invite'),role=b('facts.result.actor.role'))),
    check('staff',b('facts.result.conversation.governance_kind',cmp('all_staff','ne')),denied),
    check('department',b('facts.result.conversation.governance_kind',cmp('department','ne')),denied),
    *begin('inviteCreate',public,'prior','target'),
    read('prior','msg_invite',invite_fields,dict(conversation_id=cid,public_id=b('receipt.result.result.resource_id'),
         inviter_participant_id=actor)),
    check('prior_found',b('prior.data','not_null'),unavailable,nextBlock=None),
    call('target','invite_target',dict(body=p('body'),conversation_id=cid,actor_id=actor,
          owner_tenant_id=b('facts.result.conversation.owner_tenant_id'),external_allowed=b('facts.result.policy.external_allowed'))),
    random(),step('nonce','randomId',dict(format='token',bytes=32,encoding='base64url'),'value'),
    call('claims','invite_claims',dict(tenantId=b('facts.result.conversation.owner_tenant_id'),
         memberId=b('facts.result.conversation.owner_member_id'),invite_id=b('uuid.value'),inviter_tenant=t('identity.tenantPublicId'),
         inviter_member=t('identity.memberPublicId'),nonce=b('nonce.value'))),
    step('seal','secretCrypto',dict(operation='encrypt',credentialRef=route,aad=aad,data=b('claims.result.value')),'value'),
    hmac(b('seal.value')),clock(),
    create('invite','msg_invite',dict(public_id=b('uuid.value'),conversation_id=cid,inviter_participant_id=actor,
           target_tenant_id=b('target.result.tenant_id'),target_member_id=b('target.result.member_id'),token_hash=hex_mac,state='active',
           expires_at=b('clock.data.at',proc('datetime_normalize',dict(offsetSeconds=604800,precision='microsecond'))),
           max_uses='1',used_count='0',created_at=b('clock.data.at'),updated_at=b('clock.data.at'))),
    read('created','msg_invite','expires_at',dict(public_id=b('uuid.value'),conversation_id=cid)),exists('created',cas),
    *audit('inviteCreate',b('uuid.value'),cid,'1'),reference('inviteCreate',public,b('uuid.value'))
],responses=dict(prior_found=dict(value=dict(id=b('prior.data.public_id'),state=b('prior.data.state'),expires_at=b('prior.data.expires_at'))),
                 finish=dict(value=dict(id=b('uuid.value'),state='active',expires_at=b('created.data.expires_at'),
                         join_url=dict(template='/messenger/join#invite_token={{blocks.seal.outputs.value}}')))))

command('inviteRevoke',[
    read('source','msg_invite','conversation_id',dict(public_id=invite_id)),exists('source'),
    read('group','msg_conversation','public_id',dict(id=b('source.data.conversation_id'))),exists('group'),
    call('facts','personal_write_lock',dict(conversation_id=b('group.data.public_id'))),
    read('row','msg_invite',invite_fields,dict(conversation_id=cid,public_id=invite_id),'update'),exists('row'),
    branch('creator',b('row.data.inviter_participant_id',cmp(actor)),'hash','manager'),
    check('manager',b('facts.result.actor.role',cmp('member','ne')),denied),
    *begin('inviteRevoke',invite_id,None,'active'),
    branch('active',b('row.data.state',cmp('active')),'clock','after'),
    clock(),db('revoke','update','msg_invite','affected',dict(id=b('row.data.id'),conversation_id=cid,state='active',
         row_version=b('row.data.row_version')),fields=dict(state='revoked',updated_at=b('clock.data.at'),row_version=b('row.data.row_version',inc()))),
    one('revoke'),db('expire','update','msg_join_request','affected',dict(invite_id=b('row.data.id'),conversation_id=cid,state='pending'),
         fields=dict(state='expired',updated_at=b('clock.data.at'),decided_at=b('clock.data.at')),increments=dict(row_version='1')),
    *audit('inviteRevoke',invite_id,cid,b('row.data.row_version',inc())),
    read('after','msg_invite','row_version',dict(id=b('row.data.id'),state='revoked')),exists('after',cas),
    finish('inviteRevoke',invite_id,b('after.data.row_version',as_number))
],responses=dict(replay_yes=dict(id=invite_id,version=b('receipt.result.result.version'),replayed=True),
                 finish=dict(id=invite_id,version=b('after.data.row_version',as_number),replayed=False)))


# Reuse the membership engine without crossing a second scope inside the
# owner's grant. Return the event reference, then project under a separate
# proof bound to the newly inserted participant and the committed-in-flight log.
engine=load('membership_join_source')
engine['uuid']='messenger__group_enter'
steps={x['uuid']:x for x in engine['blocks']}
steps['owner_tenant']['inputs']['condition']=b('conversation.data.owner_tenant_id',cmp(t('subject.tenantId')))
steps['owner_actor']['inputs']['condition']=b('conversation.data.status',cmp('active'))
steps['joined']=check('joined',b('current.data','not_null',cmp(False)),unavailable,nextBlock='capacity')
steps['event']=call('event','append_event',dict(conversation_id=p('conversation_id'),event_type='member.changed',
             resource_version=b('participant.data.row_version'),payload=dict(participant_id=b('participant.data.public_id'),
             membership_version=b('participant.data.membership_version'),state='joined',reason=p('reason'))),nextBlock=None)
engine['blocks']=list(steps.values())
entered=obj(dict(conversation=dict(type='object'),participant=dict(type='object'),event=obj(dict(id=uuid,seq=ident))))
engine['resultSchema']=entered
engine.pop('responses',None)
engine['response']=dict(conversation=b('conversation.data'),participant=b('participant.data'),event=b('event.result'))
save(frags/'messenger__group_enter.json',engine)

project=load('project_membership_source')
project['uuid']='messenger__group_enter_projection'
for node in project['blocks']:
    if node['uuid']=='checked_conversation':
        node['inputs']['conditions']=[c for c in node['inputs']['conditions'] if c['fieldName'] in ('id','public_id')]
save(frags/'messenger__group_enter_projection.json',project)
fragment('group_enter_subject',obj(dict(conversation_id=ident,participant_id=ident,event_id=uuid)),
       obj(dict(tenantId=ident,memberId=ident)),[
    read('target','msg_participant',fields,dict(id=p('participant_id'),conversation_id=p('conversation_id'),state='joined')),
    exists('target'),read('event','msg_event','payload resource_version',dict(conversation_id=p('conversation_id'),
         public_id=p('event_id'),event_type='member.changed')),exists('event'),
    check('participant',b('event.data.payload.participant_id',cmp(b('target.data.public_id'))),cas),
    check('epoch',b('event.data.payload.membership_version',cmp(b('target.data.membership_version'))),cas),
    check('state',b('event.data.payload.state',cmp('joined')),cas),
    check('version',b('event.data.resource_version',cmp(b('target.data.row_version'))),cas),
    read('actor','msg_participant','role id',dict(conversation_id=p('conversation_id'),state='joined',**own)),exists('actor'),
    branch('same',b('actor.data.id',cmp(p('participant_id'))),None,'manager'),
    check('manager',b('actor.data.role',cmp('member','ne')),denied)
],dict(tenantId=b('target.data.identity_tenant_id'),memberId=b('target.data.member_id')))

job_result=obj(dict(value=join_request,projection=dict(anyOf=[entered,dict(type='null')]),conversation_id=ident))
join_conv=b('conversation.data.id')
joined_id=b('request.data.public_id')


def application_value(name):
    return dict(id=b(name+'.data.public_id'),state=b(name+'.data.state'),version=b(name+'.data.row_version',as_number))


def join_result(name,project=False):
    return dict(value=application_value(name),projection=b('enter.result') if project else None,conversation_id=join_conv)


def validate_invite(subject_tenant,subject_member):
    return [
        clock(),check('active',b('invite.data.state',cmp('active')),unavailable),
        check('expires',b('invite.data.expires_at',cmp(b('clock.data.at'),'gt','datetime')),unavailable),
        check('uses',b('invite.data.used_count',cmp(b('invite.data.max_uses'),'lt','integer')),unavailable),
        read('inviter','msg_participant','id',dict(conversation_id=join_conv,id=b('invite.data.inviter_participant_id'),state='joined'),'share'),
        exists('inviter',unavailable),
        branch('directed',b('invite.data.target_tenant_id','not_null'),'tenant','policy'),
        check('tenant',b('invite.data.target_tenant_id',cmp(subject_tenant)),unavailable),
        check('member',b('invite.data.target_member_id',cmp(subject_member)),unavailable),
        read('policy','msg_policy','external_allowed group_limit',dict(tenant_id=t('subject.tenantId'))),
        branch('cross',b('conversation.data.owner_tenant_id',cmp(subject_tenant,'ne')),'configured','participant'),
        branch('configured',b('policy.data','not_null'),'external','participant'),
        check('external',b('policy.data.external_allowed','boolean_value'),denied),
        read('participant','msg_participant','id',dict(conversation_id=join_conv,identity_tenant_id=subject_tenant,member_id=subject_member,state='joined')),
        check('vacant',b('participant.data','not_null',cmp(False)),unavailable),
    ]


def consume(subject_tenant,subject_member):
    return [
        branch('limit',b('policy.data','not_null'),'capacity','enter'),
        check('capacity',b('conversation.data.active_member_count',cmp(b('policy.data.group_limit'),'lt','integer')),'GROUP_FULL'),
        call('enter','group_enter',dict(conversation_id=join_conv,tenant_id=subject_tenant,member_id=subject_member,reason='invite')),
        db('consume','update','msg_invite','affected',dict(id=b('invite.data.id'),conversation_id=join_conv,state='active',
            row_version=b('invite.data.row_version')),fields=dict(used_count=b('invite.data.used_count',inc()),
            updated_at=b('clock.data.at'),row_version=b('invite.data.row_version',inc()))),one('consume'),
        db('accept','update','msg_join_request','affected',dict(conversation_id=join_conv,id=b('request.data.id'),state='approved'),
            fields=dict(state='joined',updated_at=b('clock.data.at')),increments=dict(row_version='1')),one('accept'),
        read('done','msg_join_request',join_fields,dict(id=b('request.data.id'),conversation_id=join_conv,state='joined')),
        exists('done',cas)
    ]


# A pre-membership lookup is always MAC-bound, even inside the secret-bearing
# owner route. The unlocked lookup only resolves the conversation PK. Locks
# follow conversation, invitation and join request order on every path.
invite_ref=dict(public_id=p('invite_id'),token_hash=p('token_hash'))
where_request = dict(invite_id=b('invite.data.id'),identity_tenant_id=tenant,member_id=member,conversation_id=join_conv)
fragment('invite_apply_locked',obj(dict(invite_id=uuid,token_hash=digest,replay=boolean)),job_result,[
    read('lookup','msg_invite','conversation_id',invite_ref),exists('lookup',unavailable),
    read('conversation','msg_conversation','id public_id owner_tenant_id active_member_count settings',dict(
        id=b('lookup.data.conversation_id'),kind='group',status='active',owner_tenant_id=t('subject.tenantId')),'update'),
    exists('conversation',unavailable),
    read('invite','msg_invite',invite_fields,dict(**invite_ref,conversation_id=join_conv),'update'),exists('invite',unavailable),
    read('old','msg_join_request',join_fields,where_request,'update'),
    branch('prior',b('old.data','not_null'),'prior_state','fresh'),
    branch('prior_state',b('old.data.state',cmp('joined')),'still_member','pending'),
    read('still_member','msg_participant','id',dict(conversation_id=join_conv,**own,state='joined')),
    check('current',b('still_member.data','not_null'),unavailable,nextBlock=None),
    branch('pending',b('old.data.state',cmp('pending')),'clock','closed'),
    check('closed',p('replay'),unavailable,nextBlock=None),
    check('fresh',p('replay',cmp(False)),unavailable),
    *validate_invite(tenant,member),
    branch('exists',b('old.data','not_null'),None,'uuid'),
    random(),create('application','msg_join_request',dict(public_id=b('uuid.value'),**where_request,state='pending')),
    read('request','msg_join_request',join_fields,where_request,'update'),exists('request',cas),
    branch('approval',b('conversation.data.settings.join_approval',proc('default_value',[False,'missing'])),None,'approve'),
    db('approve','update','msg_join_request','affected',dict(id=b('request.data.id'),state='pending'),
         fields=dict(state='approved',updated_at=b('clock.data.at'),decided_at=b('clock.data.at')),
         increments=dict(row_version='1')),one('approve'),
    *consume(tenant,member)
],responses=dict(current=join_result('old'),closed=join_result('old'),exists_yes=join_result('old'),
                 approval_yes=join_result('request'),done_present=join_result('done',True)))


def project_steps(operation,target):
    return [
        branch('replayed',b('receipt.result.state',cmp('completed')),None,'projected'),
        branch('projected',b('result.result.projection','not_null'),'project','audit_id'),
        call('project','group_enter_projection',dict(conversation=b('result.result.projection.conversation'),
             participant=b('result.result.projection.participant'),event=b('result.result.projection.event')),
             dict(fragmentUuid='messenger__group_enter_subject',params=dict(
                 conversation_id=b('result.result.conversation_id'),participant_id=b('result.result.projection.participant.id'),
                 event_id=b('result.result.projection.event.id')))),
        *audit(operation,b('result.result.value.id'),b('result.result.conversation_id'),b('result.result.value.version','canonical_json')),
        reference(operation,target,b('result.result.value.id'),b('result.result.value.version'))
    ]


subject = dict(fragmentUuid='messenger__invite_subject',params=dict(token=token))
owner_scope=dict(fragmentUuid='messenger__invite_tenant_subject',params=dict(token=token))
claim_id=b('proof.result.claims.invite_id')
command('joinApply',[
    call('session','auth__messenger_session'),call('proof','invite_proof',dict(token=token)),hmac(token),
    call('host','organization__messenger_subject_tenant_state',{},owner_scope),
    check('active',b('host.result.status',cmp('active')),unavailable),
    branch('external',b('proof.result.claims.inviter_tenant',cmp(t('identity.tenantPublicId'),'ne')),'inviter','hash'),
    call('inviter','creation_target',dict(target=dict(tenant_id=b('proof.result.claims.inviter_tenant'),member_id=b('proof.result.claims.inviter_member')))),
    call('hash','mutation_request_hash',dict(request=dict(token_hash=hex_mac))),
    call('receipt','group_idempotency_begin',dict(operation='joinApply',target_key=claim_id,key=p('key'),request_hash=b('hash.result.hash'))),
    call('result','invite_apply_locked',dict(invite_id=claim_id,token_hash=hex_mac,replay=b('receipt.result.state',cmp('completed'))),subject),
    *project_steps('joinApply',claim_id)
],response=b('result.result.value'))


join_id=p('body.join_id')
owner=load('private_event_owner')
owner['uuid']='messenger__join_manager'
save(frags/'messenger__join_manager.json',owner)
fragment('join_applicant_subject',obj(dict(join_id=uuid)),obj(dict(tenantId=ident,memberId=ident)),[
    read('request','msg_join_request','conversation_id identity_tenant_id member_id',dict(public_id=p('join_id'))),
    exists('request'),read('actor','msg_participant','role',dict(conversation_id=b('request.data.conversation_id'),**own,state='joined')),
    exists('actor'),check('authorized',b('actor.data.role',cmp('member','ne')),role_error)
],dict(tenantId=b('request.data.identity_tenant_id'),memberId=b('request.data.member_id')))

applicant_tenant=b('request.data.identity_tenant_id')
applicant_member=b('request.data.member_id')
decision=dict(enum=['approve','reject'])
fragment('join_decide_locked',obj(dict(conversation_id=ident,invite_id=ident,join_id=uuid,decision=decision,
                                      expected_version=version,actor_id=ident,replay=boolean)),job_result,[
    read('conversation','msg_conversation','id public_id owner_tenant_id active_member_count settings',dict(
         id=p('conversation_id'),owner_tenant_id=t('subject.tenantId'),kind='group',status='active'),'update'),exists('conversation'),
    read('invite','msg_invite',invite_fields,dict(conversation_id=join_conv,id=p('invite_id')),'update'),exists('invite',unavailable),
    read('request','msg_join_request',join_fields,dict(conversation_id=join_conv,invite_id=p('invite_id'),
        public_id=p('join_id')),'update'),exists('request'),
    branch('replay',p('replay'),None,'processed'),
    branch('processed',b('request.data.state',cmp('joined')),'repeat','rejected'),
    check('repeat',p('decision',cmp('approve')),cas,nextBlock=None),
    branch('rejected',b('request.data.state',cmp('rejected')),'reject_again','pending'),
    check('reject_again',p('decision',cmp('reject')),cas,nextBlock=None),
    check('pending',b('request.data.state',cmp('pending')),unavailable),
    check('current',b('request.data.row_version',cmp(p('expected_version'),'eq','integer')),cas),
    *validate_invite(applicant_tenant,applicant_member),
    branch('approve',p('decision',cmp('approve')),'approved','decline'),
    db('decline','update','msg_join_request','affected',dict(id=b('request.data.id'),state='pending',row_version=b('request.data.row_version')),
        fields=dict(state='rejected',updated_at=b('clock.data.at'),decided_at=b('clock.data.at'),
                    reviewer_participant_id=p('actor_id'),row_version=b('request.data.row_version',inc()))),one('decline'),
    read('denied','msg_join_request',join_fields,dict(id=b('request.data.id'),state='rejected')),
    check('denied_current',b('denied.data','not_null'),cas,nextBlock=None),
    db('approved','update','msg_join_request','affected',dict(id=b('request.data.id'),state='pending',row_version=b('request.data.row_version')),
        fields=dict(state='approved',updated_at=b('clock.data.at'),decided_at=b('clock.data.at'),
                    reviewer_participant_id=p('actor_id'),row_version=b('request.data.row_version',inc()))),one('approved'),
    *consume(applicant_tenant,applicant_member)
],responses=dict(replay_yes=join_result('request'),repeat=join_result('request'),reject_again=join_result('request'),
        denied_current=join_result('denied'),done_present=join_result('done',True)))

applicant_scope=dict(fragmentUuid='messenger__join_applicant_subject',params=dict(join_id=join_id))
authority=dict(fragmentUuid='messenger__join_manager',params=dict(conversation_id=cid,membership_version=epoch))
command('joinDecide',[
    read('source','msg_join_request','conversation_id invite_id identity_tenant_id',dict(public_id=join_id)),exists('source'),
    read('group','msg_conversation','public_id',dict(id=b('source.data.conversation_id'))),exists('group'),
    call('facts','personal_write_lock',dict(conversation_id=b('group.data.public_id'))),
    check('manager',b('facts.result.actor.role',cmp('member','ne')),role_error),
    *begin('joinDecide',join_id,'result','accept'),
    branch('accept',p('body.decision',cmp('approve')),'profile','result'),
    step('profile','executeFragment',dict(fragmentUuid='organization__messenger_subject_facts',params={},readScope=applicant_scope),'result'),
    branch('external',b('source.data.identity_tenant_id',cmp(b('facts.result.conversation.owner_tenant_id'),'ne')),'peer','result'),
    step('peer','executeFragment',dict(fragmentUuid='contacts__messenger_group_eligibility',params={},readScope=applicant_scope),'result'),
    check('permitted',b('peer.result.allowed'),denied),
    call('result','join_decide_locked',dict(conversation_id=cid,invite_id=b('source.data.invite_id'),join_id=join_id,
         actor_id=actor,decision=p('body.decision'),expected_version=expected,replay=b('receipt.result.state',cmp('completed'))),authority),
    *project_steps('joinDecide',join_id)
],response=b('result.result.value'))

