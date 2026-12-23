"""Regenerate Messenger announcements and member exports, without publishing."""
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

def load(name):
    return json.loads((frags / ('messenger__' + name + '.json')).read_text())


role_error = 'ROLE_FORBIDDEN'
denied = 'FORBIDDEN'
op=dict(enum=['announcementUpdate'])
receipt = obj(dict(operation=op,id=uuid,version=version,resource_id=uuid),['operation','id','version'])
saved = obj(dict(saved=dict(const=True)))
begin_input = obj(dict(operation=op,target_key=uuid,key=key,request_hash=digest))
begin_result = dict(oneOf=[obj(dict(id=ident,state=dict(const='processing'),result=dict(type='null'))),
                           obj(dict(id=ident,state=dict(const='completed'),result=receipt))])
finish_input = obj(dict(id=ident,request_hash=digest,result=receipt))
contract('announcement-idempotency-result',receipt)
fragment('announcement_receipt_check',obj(dict(operation=op,target_key=uuid,result=receipt)),saved,[
    check('operation',p('operation',cmp(p('result.operation'))),conflict),
    check('target',p('target_key',cmp(p('result.id'))),conflict)
],dict(saved=True),transaction=None)

ttl = proc('datetime_normalize', dict(offsetSeconds=86400, precision='microsecond'))
bound = dict(**own, operation_id=p('operation'), target_key=p('target_key'), idempotency_key=p('key'))
row = b('row.data.id')
processing = dict(id=row, state='processing', result=None)
fragment('announcement_idempotency_begin', begin_input, begin_result, [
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
    call('validate', 'announcement_receipt_check', dict(operation=p('operation'), target_key=p('target_key'), result=b('row.data.result_json')))
], responses=dict(reset_one=processing, created_here_yes=processing,
                  validate=dict(id=row, state='completed', result=b('row.data.result_json'))))

fragment('announcement_idempotency_finish', finish_input, saved, [
    read('row', 'msg_idempotency', 'id operation_id target_key row_version expires_at',
         dict(id=p('id'), **own, request_hash=p('request_hash'), state='processing'), 'update'),
    exists('row', conflict), clock(),
    check('live', b('row.data.expires_at', cmp(b('clock.data.at'), 'gt', 'datetime')), conflict),
    call('validate', 'announcement_receipt_check', dict(operation=b('row.data.operation_id'),
                                                   target_key=b('row.data.target_key'), result=p('result'))),
    db('save', 'update', 'msg_idempotency', 'affected',
       dict(id=row, **own, request_hash=p('request_hash'), state='processing', row_version=b('row.data.row_version')),
       fields=dict(state='completed', result_json=p('result'), updated_at=b('clock.data.at'), row_version=b('row.data.row_version', inc()))),
    one('save', conflict)
], dict(saved=True))



public = p('body.conversation_id')
def begin(operation, target, replay, proceed, scoped=True):
    material=dict(body=p('body'))
    if scoped:
        material.update(actor_epoch=epoch)
    return [
        call('hash','mutation_request_hash',dict(request=material)),
        call('receipt','announcement_idempotency_begin',dict(operation=operation,target_key=target,key=p('key'),request_hash=b('hash.result.hash'))),
        branch('replay',b('receipt.result.state',cmp('completed')),replay,proceed)
    ]


def finish(operation,target,value,**kwargs):
    return call('finish','announcement_idempotency_finish',dict(id=b('receipt.result.id'),request_hash=b('hash.result.hash'),
        result=dict(operation=operation,id=target,version=value)),**kwargs)


def lock(write=True):
    return [call('facts','personal_write_lock' if write else 'conversation_read_lock',dict(conversation_id=public)),
            check('group',b('facts.result.conversation.kind',cmp('group')))]


ids = {'announcementGet':'24908d6c-d30c-5219-b9d6-66fe93ad545a',
       'announcementUpdate':'f426c92d-baae-5522-8409-e2b38cc2abf9',
       'memberExport':'65ad27fb-0033-5dab-8976-c67d64994055'}
inspection = load('message_inspect')
definitions = inspection['inputSchema']['$defs']
ast = {'$ref':'#/$defs/Content'}
timestamp = dict(type='string',format='date-time')
display = dict(type='string',maxLength=1024,pattern='^[^\\u0000]*$')
identity = obj(dict(tenant_id=uuid,member_id=uuid,display_name=dict(type='string')))
announcement = obj(dict(id=uuid,version=version,content=ast,publisher=identity,published_at=timestamp,can_edit=boolean))
announcement['$defs'] = definitions
role = dict(enum=['owner','admin','member'])
member_row = obj(dict(display_name=display,organization_name=display,role=role,joined_at=timestamp))
label=obj(dict(id=ident,display_name=display,organization_name=display))
seat=obj(dict(member_id=ident,role=role,joined_at=timestamp))
csv = obj(dict(seats=dict(type='array',items=seat,minItems=1,maxItems=5000),
               labels=dict(type='array',items=label,minItems=1,maxItems=5000)))
commands = {}
for operation,uid in ids.items():
    name = ''.join('_' + c.lower() if c.isupper() else c for c in operation)
    listing = operation != 'announcementUpdate'
    body = dict(conversation_id=uuid)
    if not listing:
        body.update(expected_version={**version,'minimum':0},content=ast)
    header = {} if listing else {'Idempotency-Key':key}
    inputs = obj(dict(header=obj(header),query=obj(body if listing else {}),body=obj({} if listing else body)))
    request = dict(header=list(header),query=list(body) if listing else [],body=[] if listing else list(body))
    result = csv if operation=='memberExport' else announcement
    params = dict(body=t('request.query')) if listing else dict(body=t('request.body'),key=t('request.header["Idempotency-Key"]'))
    command_schema = obj(dict(body=obj(body),**({} if listing else dict(key=key))))
    if not listing:
        inputs['$defs']=definitions
        command_schema['$defs']=definitions
    commands[operation]=(name,command_schema,result)
    endpoint = dict(schemaVersion=2,module='messenger',uuid=uid,alias=operation,method='GET' if listing else 'POST',
        inputSchema=inputs,resultSchema=result,request=request,blocks=graph([call('command',name,params)]),response=b('command.result'))
    save(assets/'apis'/('messenger_'+name+'.json'),endpoint)
    contract(name.replace('_','-')+'.request',inputs)
    contract(name.replace('_','-')+'.response',result)


def command(operation,nodes,**kwargs):
    fragment(*commands[operation],nodes,transaction={**tx,'retries':3},**kwargs)


# Reading a publisher is restricted to the participant still identified by
# the current announcement, including after their membership has ended.
subject = obj(dict(tenantId=ident,memberId=ident))
subject_result = dict(tenantId=b('participant.data.identity_tenant_id'),memberId=b('participant.data.member_id'))
fragment('announcement_author_subject',obj(dict(conversation_id=ident,announcement_id=ident)),subject,[
    read('actor','msg_participant','id',dict(conversation_id=p('conversation_id'),state='joined',**own)),exists('actor'),
    read('notice','msg_announcement','publisher_participant_id',dict(id=p('announcement_id'),conversation_id=p('conversation_id'))),exists('notice'),
    read('participant','msg_participant','identity_tenant_id member_id',dict(id=b('notice.data.publisher_participant_id'),
            conversation_id=p('conversation_id'))),exists('participant')
],subject_result)
fragment('announcement_ability',obj(dict(policy=dict(enum=['all','managers','owner']),role=role,status=dict(type='string'))),
         obj(dict(can_edit=boolean)),[
    branch('active',p('status',cmp('active')),'all',None),
    branch('all',p('policy',cmp('all')),None,'owner'),
    branch('owner',p('role',cmp('owner')),None,'managers'),
    branch('managers',p('policy',cmp('managers')),'admin',None),
    branch('admin',p('role',cmp('admin')),None,None)
],responses={k:dict(can_edit=v) for k,v in dict(active_no=False,all_yes=True,owner_yes=True,
    managers_no=False,admin_yes=True,admin_no=False).items()},transaction=None)
ability = dict(policy=b('facts.result.conversation.settings.announcement',proc('default_value',['all','missing'])),
               role=b('facts.result.actor.role'),status=b('facts.result.conversation.status'))
command('announcementGet',[
    *lock(False),
    read('notice','msg_announcement','id public_id body_json row_version published_at',dict(conversation_id=cid),'share'),exists('notice'),
    step('author','executeFragment',dict(fragmentUuid='organization__messenger_participant_label',params={},
        readScope=dict(fragmentUuid='messenger__announcement_author_subject',params=dict(
           conversation_id=cid,announcement_id=b('notice.data.id')))),'result'),
    call('ability','announcement_ability',ability)
],response=dict(id=b('notice.data.public_id'),version=b('notice.data.row_version',as_number),content=b('notice.data.body_json'),
    publisher=b('author.result'),published_at=b('notice.data.published_at'),can_edit=b('ability.result.can_edit')))

# No upload grants or signed resource references accompany an announcement.
# A free-standing media/card node therefore cannot introduce a reference.
inspection['uuid']='messenger__announcement_inspect'
inspection['response']['processors'][0]['param']['maxTextCodepoints']=5000
inspection['transaction']=dict(**tx,mode='savepoint')
save(frags/'messenger__announcement_inspect.json',inspection)
fragment('announcement_mention',obj(dict(conversation_id=ident,target=obj(dict(tenant_id=uuid,member_id=uuid)))),saved,[
    call('target','contacts__target_candidate',dict(target=p('target'))),
    read('joined','msg_participant','id',dict(conversation_id=p('conversation_id'),state='joined',
        identity_tenant_id=b('target.result.tenant_id'),member_id=b('target.result.member_id'))),
    exists('joined','MENTION_FORBIDDEN')
],dict(saved=True))
invalid = 'CONTENT_INVALID'
expected = p('body.expected_version')
editor = dict(publisher_participant_id=actor,published_at=b('clock.data.at'),body_json=p('body.content'),
    plain_text=b('inspect.result.textParts',proc('array_join',dict(separator='',maxItemCodepoints=5000))))
summary = '群公告已更新。'
content=dict(schema_version=1,blocks=[dict(node_id='notice',type='paragraph',children=[dict(
             node_id='notice_text',type='text',text=summary)])])
recipient_count=b('facts.result.conversation.active_member_count',inc('-1'))
event_seq=b('facts.result.conversation.next_event_seq')
message_seq=b('facts.result.conversation.next_seq')
command('announcementUpdate',[
    *lock(),call('ability','announcement_ability',ability),check('permission',b('ability.result.can_edit'),denied),
    *begin('announcementUpdate',public,'project','inspect'),
    call('inspect','announcement_inspect',dict(content=p('body.content')),errorNextBlock='invalid',nextBlock='visible'),
    check('invalid',False,invalid),
    check('visible',b('inspect.result.hasVisibleContent'),invalid),
    check('no_card',b('inspect.result.collections.cards.length',cmp(0)),invalid),
    check('no_media',b('inspect.result.collections.media.length',cmp(0)),invalid),
    loop('mentions',b('inspect.result.collections.mentions'),'announcement_mention',
          dict(conversation_id=cid,target=t('iteration.item')),1000,'clock'),
    clock(),read('current','msg_announcement','id row_version',dict(conversation_id=cid),'update'),
    branch('present',b('current.data','not_null'),'match','initial'),
    check('initial',p('body.expected_version',cmp(0)),cas),
    random('notice_id'),
    dict(create('insert','msg_announcement',dict(public_id=b('notice_id.value'),conversation_id=cid,**editor)),nextBlock='saved'),
    check('match',b('current.data.row_version',cmp(expected,'eq','integer')),cas),
    db('change','update','msg_announcement','affected',
        dict(id=b('current.data.id'),conversation_id=cid,row_version=b('current.data.row_version')),
        fields=dict(**editor,row_version=b('current.data.row_version',inc()),updated_at=b('clock.data.at'))),one('change'),
    read('saved','msg_announcement','public_id row_version',dict(conversation_id=cid)),exists('saved',cas),
    random('message_id'),random('event_id'),random('client_id'),
    call('commit','message_commit',dict(conversation=b('facts.result.conversation'),at=b('clock.data.at')),
        dict(fragmentUuid='messenger__message_owner_subject',params=dict(conversation_id=public))),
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
    *audit('announcementUpdate',b('saved.data.public_id'),cid,b('saved.data.row_version')),
    finish('announcementUpdate',public,b('saved.data.row_version',as_number)),
    call('project','announcement_get',dict(body=dict(conversation_id=public)))
],response=b('project.result'))

# The export proof only identifies currently joined targets of the current
# owner. The organization projection deliberately has no identifier fields.
fragment('member_export_subject',obj(dict(conversation_id=ident,participant_id=ident)),subject,[
    read('conversation','msg_conversation','id',dict(id=p('conversation_id'),kind='group',status='active',
                    owner_tenant_id=tenant,owner_member_id=member)),exists('conversation'),
    read('owner','msg_participant','id',dict(conversation_id=p('conversation_id'),state='joined',role='owner',**own)),
    exists('owner',denied),
    read('policy','msg_policy','member_export_allowed',dict(tenant_id=tenant)),exists('policy','EXPORT_DISABLED'),
    check('enabled',b('policy.data.member_export_allowed','boolean_value'),'EXPORT_DISABLED'),
    read('participant','msg_participant','identity_tenant_id member_id',
         dict(id=p('participant_id'),conversation_id=p('conversation_id'),state='joined')),exists('participant')
],subject_result)
# Owner partition reads the joined roster once in deterministic order.
# Within each member tenant the Organization projection obtains only
# authorized labels by local ID, avoiding repeated cross-tenant membership SQL.
batch=obj(dict(rows=dict(type='array',items=label,maxItems=5000,minItems=1)))
membership=obj(dict(members=dict(type='array',items=ident,maxItems=5000,minItems=1)))
fragment('messenger_export_identity',membership,batch,[
    db('labels','page','member','datas',fields=['id','display_name'],page=1,pageSize=5000,
        conditions=[*cond(dict(tenant_id=t('subject.tenantId'))),
          dict(group=False,fieldName='id',conditionType='IN',fieldValue=p('members'))],
        orderBy=[dict(fieldName='id',direction='ASC')],relations=[
        dict(type='inner',table='feishu_admin.tenant',alias='org',localField='tenant_id',foreignField='id',
             fields=[{'field':'name','as':'organization_name'}])]),
    check('complete',b('labels.datas.length',cmp(p('members.length'))),cas)
],dict(rows=b('labels.datas')),module='organization')
fragment('member_export_row',obj(dict(conversation_id=ident,participant_id=ident,members=membership['properties']['members'])),batch,[
    step('identity','executeFragment',dict(fragmentUuid='organization__messenger_export_identity',
        params=dict(members=p('members')),
        readScope=dict(fragmentUuid='messenger__member_export_subject',params=dict(
           conversation_id=p('conversation_id'),participant_id=p('participant_id')))),'result')
],b('identity.result'))
command('memberExport',[
    *lock(False),
    check('active',b('facts.result.conversation.status',cmp('active')),denied),
    check('owner',b('facts.result.actor.role',cmp('owner')),denied),
    check('current_tenant',b('facts.result.conversation.owner_tenant_id',cmp(tenant)),denied),
    check('current_owner',b('facts.result.conversation.owner_member_id',cmp(member)),denied),
    read('policy','msg_policy','member_export_allowed',dict(tenant_id=tenant),'share'),exists('policy','EXPORT_DISABLED'),
    check('enabled',b('policy.data.member_export_allowed','boolean_value'),'EXPORT_DISABLED'),
    db('seats','list','msg_participant','datas',dict(conversation_id=cid,state='joined'),fields=['member_id','role','joined_at'],
       orderBy=[dict(fieldName='id',direction='ASC')],limit=5000),
    check('complete',b('seats.datas.length',cmp(b('facts.result.conversation.active_member_count'),'eq','integer')),cas),
    loop('tenants',b('facts.result.participants',proc('array_unique',dict(keyPointers=['/identity_tenant_id'],maxItems=5000))),
         'member_export_row',dict(conversation_id=cid,participant_id=t('iteration.item.id'),
            members=b('facts.result.participants',proc('array_filter',[dict(properties=dict(
                identity_tenant_id=dict(const=t('iteration.item.identity_tenant_id')))),dict(maxItems=5000)]),
                proc('array_map',dict(projection='/member_id',maxItems=5000)))),5000,'audit_id'),
    random('audit_id'), create('audit','msg_audit',
            dict(public_id=b('audit_id.value'), tenant_id=tenant, actor_member_id=member,
                 conversation_id=cid, action='memberExport', request_id=t('traceId'),
                 details=dict(resource_id=public,version=b('facts.result.conversation.row_version'),
                    count=b('seats.datas.length')), outcome='success'))
],response=dict(seats=b('seats.datas'),labels=b('tenants.results',proc('array_map',dict(maxItems=5000,projection='/rows')),proc('array_flatten',dict(maxItems=5000)))))

