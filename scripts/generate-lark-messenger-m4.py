"""Regenerate the reviewed Messenger personal, label and mark DSL assets.
The published runtime reads the checked-in JSON. This script never publishes.
"""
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


def fragment(name, inputs, outputs, nodes, response=None, responses=None, transaction=tx):
    uid = 'messenger__' + name
    item = dict(schemaVersion=2, module='messenger', uuid=uid, fragment=True,
                params=[dict(key=k) if k == 'retention_days' else k for k in inputs['properties']], inputSchema=inputs, resultSchema=outputs,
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


# The receipt stores opaque ID/version references only. Request hashes bind the
# current membership epoch; changed epochs with a reused key must not replay.
mutations = ['personalStateUpdate', 'markPut', 'markDelete', 'labelAssign', 'labelDelete', 'deliveryAck',
             'messageHide', 'reactionPut', 'reactionDelete', 'threadFollow', 'pinDelete']
operations = mutations + ['labelCreate', 'readUpdate', 'pinPut']
op = dict(enum=operations)
target = dict(anyOf=[uuid, dict(const='labels')])
mutation = obj(dict(id=uuid, version=version))
receipt_mutation = obj(dict(kind=dict(const='mutation'), value=mutation))
receipt_label = obj(dict(kind=dict(const='reference'), resource=dict(const='label'), id=uuid))
receipt_read = obj(dict(kind=dict(const='reference'), resource=dict(const='read_state'), id=uuid, membership_version=ident))
receipt_pin = obj(dict(kind=dict(const='reference'), resource=dict(const='pin'), id=uuid, pin_id=uuid))
receipt = dict(oneOf=[receipt_mutation, receipt_label, receipt_read, receipt_pin])
begin_input = obj(dict(operation=op, target_key=target, key=key, request_hash=digest))
begin_result = dict(oneOf=[obj(dict(id=ident, state=dict(const='processing'), result=dict(type='null'))),
                           obj(dict(id=ident, state=dict(const='completed'), result=receipt))])
finish_input = obj(dict(id=ident, request_hash=digest, result=receipt))
saved = obj(dict(saved=dict(const=True)))
for name, schema in [('result', receipt), ('begin.request', begin_input), ('begin.response', begin_result),
                     ('finish.request', finish_input), ('finish.response', saved)]:
    contract('mutation-idempotency-' + name, schema)

fragment('mutation_receipt_check', obj(dict(operation=op, target_key=target, result=receipt)), saved, [
    branch('create_label', p('operation', cmp('labelCreate')), 'label_target', 'read_state'),
    check('label_target', p('target_key', cmp('labels')), conflict),
    check('label_reference', p('result.resource', cmp('label')), conflict, nextBlock=None),
    branch('read_state', p('operation', cmp('readUpdate')), 'read_reference', 'pin_reference'),
    check('read_reference', p('result.resource', cmp('read_state')), conflict),
    check('read_target', p('result.id', cmp(p('target_key'))), conflict, nextBlock=None),
    branch('pin_reference', p('operation', cmp('pinPut')), 'pin_result', 'is_mutation'),
    check('pin_result', p('result.resource', cmp('pin')), conflict),
    check('pin_target', p('result.id', cmp(p('target_key'))), conflict, nextBlock=None),
    check('is_mutation', p('result.kind', cmp('mutation')), conflict),
    check('mutation_target', p('result.value.id', cmp(p('target_key'))), conflict)
], dict(saved=True), transaction=None)

ttl = proc('datetime_normalize', dict(offsetSeconds=86400, precision='microsecond'))
bound = dict(**own, operation_id=p('operation'), target_key=p('target_key'), idempotency_key=p('key'))
row = b('row.data.id')
processing = dict(id=row, state='processing', result=None)
fragment('mutation_idempotency_begin', begin_input, begin_result, [
    check('target_kind', p('operation', cmp('labelCreate'), cmp(p('target_key', cmp('labels')))), conflict),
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
    call('validate', 'mutation_receipt_check', dict(operation=p('operation'), target_key=p('target_key'), result=b('row.data.result_json')))
], responses=dict(reset_one=processing, created_here_yes=processing,
                  validate=dict(id=row, state='completed', result=b('row.data.result_json'))))

fragment('mutation_idempotency_finish', finish_input, saved, [
    read('row', 'msg_idempotency', 'id operation_id target_key row_version expires_at',
         dict(id=p('id'), **own, request_hash=p('request_hash'), state='processing'), 'update'),
    exists('row', conflict), clock(),
    check('live', b('row.data.expires_at', cmp(b('clock.data.at'), 'gt', 'datetime')), conflict),
    call('validate', 'mutation_receipt_check', dict(operation=b('row.data.operation_id'),
                                                   target_key=b('row.data.target_key'), result=p('result'))),
    db('save', 'update', 'msg_idempotency', 'affected',
       dict(id=row, **own, request_hash=p('request_hash'), state='processing', row_version=b('row.data.row_version')),
       fields=dict(state='completed', result_json=p('result'), updated_at=b('clock.data.at'), row_version=b('row.data.row_version', inc()))),
    one('save', conflict)
], dict(saved=True))

# X-lock the conversation before locking its participant, personal state and
# epoch. No transaction upgrades a shared lock later to append a private event.
write_lock = json.loads((frags / 'messenger__conversation_read_lock.json').read_text())
write_lock['uuid'] = 'messenger__personal_write_lock'
for node in write_lock['blocks']:
    if node['uuid'] == 'session':
        node['inputs']['fragmentUuid'] = 'auth__messenger_session'
    if node['uuid'] in ('conversation', 'actor', 'epoch', 'personal'):
        node['inputs']['lock'] = 'update'
    if node['uuid'] == 'personal' and 'muted' not in node['inputs']['fields']:
        node['inputs']['fields'].append('muted')
# Dissolution preserves history but freezes mutations and durable events.
# Verify the actor first to avoid disclosing status to a non-member.
for node in write_lock['blocks']:
    if node['uuid'] == 'personal_current':
        write_lock['blocks'].append(check('writable', b('conversation.data.status', cmp('active')),
                                          'FORBIDDEN', nextBlock=node['nextBlock']))
        node['nextBlock'] = 'writable'
        break
save(frags / 'messenger__personal_write_lock.json', write_lock)

owner_proof = obj(dict(conversation_id=ident, membership_version=ident))
fragment('private_event_owner', owner_proof, obj(dict(tenantId=ident, memberId=ident)), [
    read('conversation', 'msg_conversation', 'owner_tenant_id owner_member_id', dict(id=p('conversation_id'))),
    exists('conversation'),
    read('actor', 'msg_participant', 'id', dict(**own, conversation_id=p('conversation_id'),
                                               membership_version=p('membership_version'), state='joined')),
    exists('actor'),
    read('epoch', 'msg_membership_epoch', 'id', dict(conversation_id=p('conversation_id'), participant_id=b('actor.data.id'),
                                                     membership_version=p('membership_version'), valid_to_version=None, left_at=None)),
    exists('epoch')
], dict(tenantId=b('conversation.data.owner_tenant_id'), memberId=b('conversation.data.owner_member_id')))

event_types = ['personal.updated', 'mark.updated', 'read.updated', 'message.hidden', 'thread.updated']
event_input = obj(dict(**owner_proof['properties'], resource_id=uuid, event_type=dict(enum=event_types), resource_version=ident))
event_result = obj(dict(id=uuid, seq=ident))
contract('member-private-event', obj(dict(schema_version=dict(const=1), audience=dict(const='member'),
                                         identity_tenant_id=ident, member_id=ident, membership_version=ident, resource_id=uuid)))
fragment('private_event', event_input, event_result, [
    call('event', 'append_event',
         dict(conversation_id=p('conversation_id'), event_type=p('event_type'), resource_version=p('resource_version'),
              payload=dict(schema_version=1, audience='member', identity_tenant_id=tenant, member_id=member,
                           membership_version=p('membership_version'), resource_id=p('resource_id'))),
         dict(fragmentUuid='messenger__private_event_owner',
              params=dict(conversation_id=p('conversation_id'), membership_version=p('membership_version'))))
], b('event.result'))


# Bind identifiers from the migration ledger, never recompute them from DSL paths.
ids = {
    'messageHide': '34ca088d-b50f-5ad9-b467-69b81fc2e96b',
    'reactionPut': '398de917-4dda-58b2-b281-cb1045b14ae9',
    'reactionDelete': '90ea3d91-9d8e-518d-b0ff-11554ee0b5ef',
    'threadFollow': '4cb35d73-ffcf-5a66-aeb5-6df1fa9f440c',
    'pinList': 'e2fe433b-1517-52d2-80dd-a5211bd811a0',
    'pinPut': '89ed216b-be6e-5fe3-8b60-f48b0fcbc7a1',
    'pinDelete': 'cc4bf486-0047-57ad-a845-4669d0964061',
    'personalStateUpdate': 'eb1e394d-e8f8-5b6a-841a-337e59e2800a',
    'markPut': '000c0852-4901-5f28-b164-40d2e8b8cbb0',
    'markDelete': '2c68a64a-4e33-52c9-8011-607d9ee334aa',
    'labelList': '9fa49c5a-70ad-5181-8dce-835a6513ecc4',
    'labelCreate': '91836303-5fa9-5d01-bae8-39a3a52f4301',
    'labelDelete': 'b7fea5e2-998b-5146-aa6a-8f278d49edd6',
    'labelAssign': '7dd02659-9ec9-5bb6-bfe3-ac6219785095',
}
private_fields = ['pinned', 'muted', 'marked', 'completed', 'manual_unread']
preference = obj(dict(conversation_id=uuid, expected_version=version, **dict.fromkeys(private_fields, boolean)),
                 ['conversation_id', 'expected_version'])
preference['minProperties'] = 3
label_name = dict(type='string', minLength=1, maxLength=30)
label = obj(dict(id=uuid, name=label_name, conversation_ids=dict(type='array', items=uuid, maxItems=5000)))
label_list = dict(type='array', items=label, maxItems=20)
mutation_out = obj(dict(**mutation['properties'], replayed=boolean))
emoji = dict(type='string', minLength=1, maxLength=64,
             pattern=r'^(?:\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?){0,7}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)$')
pin = obj(dict(id=uuid, message_id=uuid, is_top=boolean))
pins = dict(type='array', items=pin, maxItems=5000)
bodies = dict(messageHide=obj(dict(message_id=uuid, hidden=dict(const=True))),
              reactionPut=obj(dict(message_id=uuid, emoji=emoji)), reactionDelete=obj(dict(message_id=uuid, emoji=emoji)),
              threadFollow=obj(dict(message_id=uuid, following=boolean)), pinList=obj(dict(conversation_id=uuid)),
              pinPut=obj(dict(message_id=uuid, is_top=boolean, expected_version=version)), pinDelete=obj(dict(message_id=uuid)),
              personalStateUpdate=preference, markPut=obj(dict(message_id=uuid)), markDelete=obj(dict(message_id=uuid)),
              labelList=obj({}), labelCreate=obj(dict(name=label_name)), labelDelete=obj(dict(label_id=uuid)),
              labelAssign=obj(dict(label_id=uuid, conversation_id=uuid, assigned=boolean)))
commands = {}
for operation, uid in ids.items():
    name = ''.join('_' + c.lower() if c.isupper() else c for c in operation)
    body = bodies[operation]
    is_list = operation in ('labelList', 'pinList')
    header = {} if is_list else {'Idempotency-Key': key}
    inputs = obj(dict(header=obj(header), query=body if is_list else obj({}), body=obj({}) if is_list else body))
    result = {'labelList': label_list, 'labelCreate': label, 'pinList': pins, 'pinPut': pin}.get(operation, mutation_out)
    command = {k: t('request.query.'+k) for k in body['properties']} if is_list else dict(body=t('request.body'), key=t('request.header["Idempotency-Key"]'))
    commands[operation] = (name, body if is_list else obj(dict(body=body, key=key)), result)
    request = dict(header=list(header), query=list(body['properties']) if is_list else [], body=[] if is_list else [dict(key=k, **({'processors': ['trim']} if k == 'name' else {}))
                                                       for k in body['properties']])
    endpoint = dict(schemaVersion=2, module='messenger', uuid=uid, alias=operation, method='GET' if is_list else 'POST',
                    request=request, inputSchema=inputs, resultSchema=result,
                    blocks=graph([call('command', name, command)]),
                    response=b('command.result.items' if is_list else 'command.result'))
    save(assets / 'apis' / ('messenger_' + name + '.json'), endpoint)
    contract('m4-' + name.replace('_', '-') + '.request', inputs)
    contract('m4-' + name.replace('_', '-') + '.response', result)


def command(operation, nodes, **kwargs):
    name, inputs, result = commands[operation]
    fragment(name, inputs, obj(dict(items=result)) if operation in ('labelList', 'pinList') else result, nodes,
             transaction={**tx, 'retries': 3}, **kwargs)


def audit(oper, target_id, convo, resource_version):
    return [random('audit_id'), create('audit', 'msg_audit',
            dict(public_id=b('audit_id.value'), tenant_id=tenant, actor_member_id=member,
                 conversation_id=convo, action=oper, request_id=t('traceId'),
                 details=dict(resource_id=target_id, version=resource_version), outcome='success'))]


def event(kind, target_id, resource_version):
    return call('event', 'private_event', dict(conversation_id=cid, membership_version=epoch, resource_id=target_id,
                                                event_type=kind, resource_version=resource_version))


def start(operation, target, next_id, with_epoch=False, replay=None):
    args = dict(body=p('body'))
    if with_epoch:
        args['membership_version'] = epoch
    return [
        call('hash', 'mutation_request_hash', dict(request=args)),
        call('receipt', 'mutation_idempotency_begin', dict(operation=operation, target_key=target, key=p('key'),
                                                           request_hash=b('hash.result.hash'))),
        branch('replay', b('receipt.result.state', cmp('completed')), replay, next_id)
    ]


def finish(result, name='finish', **kwargs):
    return call(name, 'mutation_idempotency_finish',
                dict(id=b('receipt.result.id'), request_hash=b('hash.result.hash'), result=result), **kwargs)


def mutation_response(target, v):
    return dict(id=target, version=v, replayed=False)


def mutation_finish(target, v, **kwargs):
    return finish(dict(kind='mutation', value=dict(id=target, version=v)), **kwargs)


fragment('mutation_request_hash', obj(dict(request=dict(type='object'))), obj(dict(hash=digest)), [],
         dict(hash=p('request', 'canonical_json', proc('digest', 'hex'))), transaction=None)
replayed = dict(id=b('receipt.result.result.value.id'), version=b('receipt.result.result.value.version'), replayed=True)
cid = b('facts.result.conversation.id')
actor = b('facts.result.actor.id')
epoch = b('facts.result.actor.membership_version')
personal_v = b('facts.result.personal.row_version', inc())
public_conv = p('body.conversation_id')
fields = {k: p('body.' + k, proc('default_value', [b('facts.result.personal.' + k, 'boolean_value'), 'missing']))
          for k in private_fields}
command('personalStateUpdate', [
    call('facts', 'personal_write_lock', dict(conversation_id=public_conv)),
    *start('personalStateUpdate', public_conv, 'check_version', True),
    check('check_version', b('facts.result.personal.row_version', cmp(p('body.expected_version'), 'eq', 'integer')), cas),
    clock(),
    db('update', 'update', 'msg_personal_state', 'affected',
       dict(id=b('facts.result.personal.id'), participant_id=actor, conversation_id=cid,
            membership_version=epoch, row_version=b('facts.result.personal.row_version')),
       fields=dict(**fields, row_version=personal_v, updated_at=b('clock.data.at'))),
    one('update'), event('personal.updated', public_conv, personal_v),
    *audit('personalStateUpdate', public_conv, cid, personal_v),
    mutation_finish(public_conv, b('facts.result.personal.row_version', inc(), as_number))
], responses=dict(replay_yes=replayed, finish=mutation_response(public_conv, b('facts.result.personal.row_version', inc(), as_number))))

# Locate by opaque ID, then lock the authoritative conversation and re-read
# the message in its scope. Visibility includes epoch, history, hide and TTL.
msg = p('body.message_id')
message_where = dict(conversation_id=cid, public_id=msg)
fragment('mark_visible_message', obj(dict(message_id=uuid, conversation_id=ident, participant_id=ident,
                                         history_from_seq=ident, next_seq=ident, retention_days=dict(type=['string', 'null']))),
         obj(dict(id=ident, version=ident)), [
    read('message', 'msg_message', 'id row_version sent_at expires_at seq',
         dict(conversation_id=p('conversation_id'), public_id=p('message_id'), status='active', recalled_at=None), 'share'),
    exists('message'),
    check('in_history', b('message.data.seq', cmp(p('history_from_seq'), 'ge', 'integer'))),
    check('committed', b('message.data.seq', cmp(p('next_seq'), 'lt', 'integer'))),
    read('hidden', 'msg_hidden', 'id', dict(conversation_id=p('conversation_id'), message_id=b('message.data.id'),
                                           participant_id=p('participant_id')), 'share'),
    check('visible', b('hidden.data', 'not_null', cmp(False))), clock(),
    check('sent', b('message.data.sent_at', cmp(b('clock.data.at'), 'le', 'datetime'))),
    branch('expiry', b('message.data.expires_at', 'not_null'), 'before_expiry', 'retention'),
    check('before_expiry', b('message.data.expires_at', cmp(b('clock.data.at'), 'gt', 'datetime'))),
    branch('retention', p('retention_days', 'not_null'), 'retained', None),
    check('retained', b('clock.data.at', proc('datetime_diff', dict(unit='days', **{'from': b('message.data.sent_at')})),
                        cmp(p('retention_days'), 'lt', 'integer')))
], dict(id=b('message.data.id'), version=b('message.data.row_version')))
for operation in ('markPut', 'markDelete'):
    put = operation == 'markPut'
    where = dict(conversation_id=cid, message_id=b('visible.result.id'), participant_id=actor)
    changes = [branch('present', b('mark.data', 'not_null'), 'noop', 'uuid'),
               random(), create('insert', 'msg_mark', dict(public_id=b('uuid.value'), **where))] if put else [
        exists('mark'), db('remove', 'delete', 'msg_mark', 'affected', dict(id=b('mark.data.id'), **where)), one('remove')]
    # The event sequence versions each personal mutation without changing the message itself.
    event_v = b('facts.result.conversation.next_event_seq')
    out_v = b('facts.result.conversation.next_event_seq', as_number)
    no_op_v = b('mark.data.row_version', as_number)
    results = dict(replay_yes=replayed, finish=mutation_response(msg, out_v))
    if put:
        results['noop'] = mutation_response(msg, no_op_v)
        changes[2]['inputs']['fields']['row_version'] = event_v
    command(operation, [
        read('target', 'msg_message', 'conversation_id', dict(public_id=msg)), exists('target'),
        read('conversation', 'msg_conversation', 'public_id', dict(id=b('target.data.conversation_id'))), exists('conversation'),
        call('facts', 'personal_write_lock', dict(conversation_id=b('conversation.data.public_id'))),
        call('visible', 'mark_visible_message', dict(message_id=msg, conversation_id=cid, participant_id=actor,
                                                    history_from_seq=b('facts.result.actor.history_from_seq'),
                                                    next_seq=b('facts.result.conversation.next_seq'),
                                                    retention_days=b('facts.result.policy.retention_days'))),
        *start(operation, msg, 'mark', True),
        read('mark', 'msg_mark', 'id row_version', where, 'update'), *changes,
        event('mark.updated', msg, event_v), *audit(operation, msg, cid, event_v),
        mutation_finish(msg, out_v, nextBlock=None),
        *([mutation_finish(msg, no_op_v, name='noop')] if put else [])
    ], responses=results)


# A label association is only an index. Lock and recheck each live conversation
# before returning its UUID, including on an idempotent create replay.
label_key = p('body.label_id')
label_row = b('label.data.id')
label_lookup = dict(**own, public_id=label_key)
actor_session = [call('tenant', 'organization__require_active_tenant'), call('session', 'auth__require_session')]
label_guard = [call('tenant', 'organization__require_active_tenant'),
               read('actor', 'member', 'id', dict(tenant_id=tenant, id=member), 'update'), exists('actor'),
               call('session', 'auth__require_session')]
# Take the member X lock before the session guard, which may already hold S locks.
fragment('label_conversation_current', obj(dict(conversation_id=ident)), obj(dict(id=uuid)), [
    read('conv', 'msg_conversation', 'public_id', dict(id=p('conversation_id'))), exists('conv'),
    call('facts', 'conversation_read_lock', dict(conversation_id=b('conv.data.public_id'))),
    check('still_bound', b('facts.result.conversation.id', cmp(p('conversation_id'))))
], dict(id=b('conv.data.public_id')), transaction={**tx, 'mode': 'savepoint'})
fragment('label_conversation_visible', obj(dict(conversation_id=ident)),
         obj(dict(id=dict(anyOf=[uuid, dict(type='null')]))), [
    call('access', 'label_conversation_current', dict(conversation_id=p('conversation_id')),
         nextBlock=None, errorNextBlock='revoked'),
    check('revoked', t('error.code', proc('schema_check', dict(enum=[missing, 'TENANT_FROZEN', 'FILE_UNAVAILABLE'])),
                       'not_null'), 'POLICY_UNAVAILABLE')
], responses=dict(access=dict(id=b('access.result.id')), revoked=dict(id=None)))
fragment('label_public', obj(dict(label_id=uuid)), label, [
    read('label', 'msg_label', 'id public_id name', dict(**own, public_id=p('label_id')), 'share'), exists('label'),
    db('links', 'list', 'msg_label_conversation', 'datas', dict(label_id=label_row), fields=['conversation_id'],
       orderBy=[dict(fieldName='conversation_id', direction='ASC')], limit=5001),
    check('bounded', b('links.datas.length', cmp(5000, 'le')), 'POLICY_UNAVAILABLE'),
    loop('visible', b('links.datas'), 'label_conversation_visible', dict(conversation_id=t('iteration.item.conversation_id')), 5000, None)
], dict(id=b('label.data.public_id'), name=b('label.data.name'), conversation_ids=b('visible.results',
        proc('array_filter', [obj(dict(id=uuid)), dict(maxItems=5000)]),
        proc('array_map', dict(projection='/id', maxItems=5000)))))
command('labelList', [
    *actor_session,
    db('labels', 'list', 'msg_label', 'datas', own, fields=['public_id'],
       orderBy=[dict(fieldName=k, direction='ASC') for k in ('sort_order', 'id')], limit=21),
    loop('items', b('labels.datas'), 'label_public', dict(label_id=t('iteration.item.public_id')), 20, None)
], response=dict(items=b('items.results')))
command('labelCreate', [
    *label_guard, *start('labelCreate', 'labels', 'duplicate', replay='existing'),
    call('existing', 'label_public', dict(label_id=b('receipt.result.result.id')), nextBlock=None),
    read('duplicate', 'msg_label', 'id', dict(**own, name=p('body.name'))),
    check('unique', b('duplicate.data', 'not_null', cmp(False)), 'LABEL_EXISTS'),
    db('size', 'count', 'msg_label', 'total', own),
    check('capacity', b('size.total', cmp(20, 'lt')), 'LABEL_LIMIT'),
    random(), create('insert', 'msg_label', dict(public_id=b('uuid.value'), **own, name=p('body.name'), sort_order=b('size.total'))),
    *audit('labelCreate', b('uuid.value'), None, '1'),
    finish(dict(kind='reference', resource='label', id=b('uuid.value'))),
    call('created', 'label_public', dict(label_id=b('uuid.value')))
], responses=dict(existing=b('existing.result'), created=b('created.result')))
label_after = b('label.data.row_version', inc())
label_v = b('label.data.row_version', inc(), as_number)
label_where = dict(id=label_row, **label_lookup, row_version=b('label.data.row_version'))
link_where = dict(label_id=label_row, conversation_id=cid)
command('labelAssign', [
    call('facts', 'conversation_read_lock', dict(conversation_id=public_conv)),
    read('label', 'msg_label', 'id row_version', label_lookup, 'update'), exists('label'),
    *start('labelAssign', label_key, 'link', True),
    read('link', 'msg_label_conversation', 'id', link_where, 'update'),
    branch('same', b('link.data', 'not_null', cmp(p('body.assigned'))), 'noop', 'desired'),
    mutation_finish(label_key, b('label.data.row_version', as_number), name='noop', nextBlock=None),
    branch('desired', p('body.assigned'), 'uuid', 'remove'),
    random(), {**create('insert', 'msg_label_conversation', dict(public_id=b('uuid.value'), **link_where)), 'nextBlock': 'clock'},
    db('remove', 'delete', 'msg_label_conversation', 'affected', dict(id=b('link.data.id'), **link_where)),
    one('remove'), clock(),
    db('advance', 'update', 'msg_label', 'affected', label_where, fields=dict(row_version=label_after, updated_at=b('clock.data.at'))),
    one('advance'), *audit('labelAssign', label_key, cid, label_after),
    mutation_finish(label_key, label_v)
], responses=dict(replay_yes=replayed, noop=mutation_response(label_key, b('label.data.row_version', as_number)),
                  finish=mutation_response(label_key, label_v)))
command('labelDelete', [
    *label_guard,
    # A completed delete no longer has a parent row. Only the owner's matching
    # receipt can replay, otherwise a missing or foreign label is invisible.
    *start('labelDelete', label_key, 'label'),
    read('label', 'msg_label', 'id row_version', label_lookup, 'update'), exists('label'),
    db('unlink', 'delete', 'msg_label_conversation', 'affected', dict(label_id=label_row)),
    db('remove', 'delete', 'msg_label', 'affected', label_where),
    one('remove'), *audit('labelDelete', label_key, None, label_after),
    mutation_finish(label_key, label_v)
], responses=dict(replay_yes=replayed, finish=mutation_response(label_key, label_v)))


# Conversation-wide changes expose only a message reference in the log.
# The fan-out projection still has to re-authorize each recipient.
def shared_event(kind, v):
    return call('event', 'append_event',
                dict(conversation_id=cid, event_type=kind, resource_version=v,
                     payload=dict(schema_version=1, message_id=msg)),
                dict(fragmentUuid='messenger__private_event_owner', params=dict(conversation_id=cid, membership_version=epoch)))


event_seq = b('facts.result.conversation.next_event_seq')
event_number = b('facts.result.conversation.next_event_seq', as_number)
message_id = b('target.data.id')
visible_id = b('visible.result.message.id')
resource_version = b('visible.result.message.row_version', as_number)
target_nodes = [
    read('target', 'msg_message', 'id conversation_id', dict(public_id=msg)), exists('target'),
    read('conversation', 'msg_conversation', 'public_id', dict(id=b('target.data.conversation_id'))), exists('conversation'),
    call('facts', 'personal_write_lock', dict(conversation_id=b('conversation.data.public_id')))
]


def visibility(oper):
    code = 'MESSAGE_UNAVAILABLE' if oper in ('reactionPut', 'pinPut') else missing
    return [
        clock(),
        call('visible', 'message_visibility', dict(message_id=msg, conversation_id=cid, actor_id=actor, at=b('clock.data.at'),
             history_from_seq=b('facts.result.actor.history_from_seq'), retention_days=b('facts.result.policy.retention_days'))),
        check('same_message', b('visible.result.message.id', cmp(message_id))),
        check('committed', b('visible.result.message.seq', cmp(b('facts.result.conversation.next_seq'), 'lt', 'integer'))),
        check('available', b('visible.result.status', cmp('active')), code),
    ]


# Hiding is terminal for the viewer. For retries, verify the current member
# and history window before reading their own tombstone. Never return content.
hidden_key = dict(conversation_id=cid, message_id=message_id, participant_id=actor)
hidden_version = b('hidden.data.row_version', as_number)
new_personal_version = b('facts.result.personal.row_version', inc(), as_number)
command('messageHide', [
    *target_nodes,
    read('source', 'msg_message', 'id seq', dict(id=message_id, conversation_id=cid, public_id=msg), 'share'),
    exists('source'),
    check('in_history', b('source.data.seq', cmp(b('facts.result.actor.history_from_seq'), 'ge', 'integer'))),
    check('sent', b('source.data.seq', cmp(b('facts.result.conversation.next_seq'), 'lt', 'integer'))),
    read('hidden', 'msg_hidden', 'id row_version', hidden_key, 'update'),
    *start('messageHide', msg, 'already', True),
    branch('already', b('hidden.data', 'not_null'), 'noop', 'clock'),
    mutation_finish(msg, hidden_version, name='noop', nextBlock=None),
    *visibility('messageHide'), random(),
    create('insert', 'msg_hidden', dict(public_id=b('uuid.value'), **hidden_key, row_version=personal_v)),
    call('unread', 'unread_facts', dict(conversation_id=cid, participant_id=actor, membership_version=epoch,
         history_from_seq=b('facts.result.epoch.history_from_seq'), unread_from_seq=b('facts.result.epoch.unread_from_seq'),
         retention_days=b('facts.result.policy.retention_days'), last_read_seq=b('facts.result.personal.last_read_seq'))),
    event('message.hidden', msg, personal_v),
    db('advance', 'update', 'msg_personal_state', 'affected',
       dict(conversation_id=cid, participant_id=actor, membership_version=epoch, row_version=b('facts.result.personal.row_version')),
       fields=dict(unread_count=b('unread.result.count'), as_of_event_seq=b('event.result.seq'),
                   row_version=personal_v, updated_at=b('clock.data.at'))),
    one('advance'), *audit('messageHide', msg, cid, personal_v), mutation_finish(msg, new_personal_version)
], responses=dict(replay_yes=replayed, noop=mutation_response(msg, hidden_version), finish=mutation_response(msg, new_personal_version)))

for operation in ('reactionPut', 'reactionDelete', 'threadFollow'):
    follow = operation == 'threadFollow'
    relation = 'msg_thread_follow' if follow else 'msg_reaction'
    changes = dict(conversation_id=cid, participant_id=actor)
    if follow:
        changes.update(root_message_id=visible_id)
    else:
        changes.update(message_id=visible_id, emoji=p('body.emoji'))
    desired = p('body.following') if follow else operation == 'reactionPut'
    checks = [check('in_group', b('facts.result.conversation.kind', cmp('group'))),
              check('is_root', b('visible.result.message.root_message_id', cmp(None)))] if follow else []
    nodes = [
        *target_nodes, *visibility(operation), *checks,
        *start(operation, msg, 'relation', True),
        read('relation', relation, 'id row_version', changes, 'update'),
        branch('same', b('relation.data', 'not_null', cmp(desired)), 'noop', 'desired' if follow else ('uuid' if desired else 'remove')),
        mutation_finish(msg, resource_version, name='noop', nextBlock=None),
    ]
    if follow:
        nodes.append(branch('desired', desired, 'uuid', 'remove'))
    if follow or desired:
        nodes.extend([random(), {**create('insert', relation, dict(public_id=b('uuid.value'), **changes, row_version=event_seq)),
                                  'nextBlock': 'event'}])
    if follow or not desired:
        nodes.extend([db('remove', 'delete', relation, 'affected', dict(id=b('relation.data.id'), **changes)), one('remove')])
    nodes.extend([event('thread.updated', msg, event_seq) if follow else shared_event('reaction.updated', event_seq),
                  *audit(operation, msg, cid, event_seq), mutation_finish(msg, event_number)])
    command(operation, nodes, responses=dict(replay_yes=replayed, noop=mutation_response(msg, resource_version),
                                             finish=mutation_response(msg, event_number)))

# Pin receipts refer to a particular pin incarnation. Re-creation after delete
# cannot make an obsolete successful PUT replay as a different resource.
pin_known = dict(id=b('pin.data.public_id'), message_id=msg, is_top=b('pin.data.is_top', 'boolean_value'))
pin_scope = dict(conversation_id=cid, message_id=visible_id)
pin_kind = b('facts.result.conversation.settings.pin', proc('default_value', ['all', 'missing']))
fragment('pin_permission', obj(dict(policy=dict(enum=['all', 'managers', 'owner']),
                                    role=dict(enum=['owner', 'admin', 'member']))), obj(dict(allowed=dict(const=True))), [
    branch('all', p('policy', cmp('all')), None, 'owner'),
    branch('owner', p('role', cmp('owner')), None, 'manager'),
    check('manager', p('policy', cmp('managers')), 'FORBIDDEN'),
    check('admin', p('role', cmp('admin')), 'FORBIDDEN')
], dict(allowed=True))


def pin_guard(operation):
    return [
        *target_nodes,
        check('group', b('facts.result.conversation.kind', cmp('group'))),
        *visibility(operation),
        call('permission', 'pin_permission', dict(policy=pin_kind, role=b('facts.result.actor.role'))),
        read('pin', 'msg_pin', 'id public_id row_version is_top', pin_scope, 'update')
    ]


def pin_receipt(ref, name):
    return finish(dict(kind='reference', resource='pin', id=msg, pin_id=ref), name=name, nextBlock=None)


def change_top(record, value, name):
    changes = dict(is_top=value, row_version=b(record + '.data.row_version', inc()), updated_at=b('clock.data.at'))
    if record == 'pin':
        changes['actor_participant_id'] = actor
    return db(name, 'update', 'msg_pin', 'affected',
              dict(id=b(record + '.data.id'), row_version=b(record + '.data.row_version'), conversation_id=cid), fields=changes)


command('pinPut', [
    *pin_guard('pinPut'),
    *start('pinPut', msg, 'version', True, 'pin_present'),
    exists('pin'),
    check('same_pin', b('pin.data.public_id', cmp(b('receipt.result.result.pin_id'))), nextBlock=None),
    check('version', b('facts.result.conversation.row_version', cmp(p('body.expected_version'), 'eq', 'integer')), cas),
    branch('existing', b('pin.data', 'not_null'), 'unchanged', 'promote'),
    branch('unchanged', b('pin.data.is_top', 'boolean_value', cmp(p('body.is_top'))), 'noop', 'promote'),
    pin_receipt(b('pin.data.public_id'), 'noop'),
    branch('promote', p('body.is_top'), 'old_top', 'editing'),
    read('old_top', 'msg_pin', 'id row_version', dict(conversation_id=cid, is_top=True), 'update'),
    branch('clear', b('old_top.data', 'not_null'), 'demote', 'editing'),
    change_top('old_top', False, 'demote'), one('demote'),
    branch('editing', b('pin.data', 'not_null'), 'change', 'uuid'),
    change_top('pin', p('body.is_top'), 'change'), one('change', nextBlock='event'),
    random(), create('insert', 'msg_pin', dict(public_id=b('uuid.value'), **pin_scope, actor_participant_id=actor, is_top=p('body.is_top'))),
    shared_event('pin.updated', event_seq), *audit('pinPut', msg, cid, event_seq),
    read('saved', 'msg_pin', 'public_id is_top', pin_scope), exists('saved'),
    pin_receipt(b('saved.data.public_id'), 'finish')
], responses=dict(same_pin=pin_known, noop=pin_known, finish=dict(id=b('saved.data.public_id'), message_id=msg,
                                                                  is_top=b('saved.data.is_top', 'boolean_value'))))

command('pinDelete', [
    *pin_guard('pinDelete'), *start('pinDelete', msg, 'existing', True),
    branch('existing', b('pin.data', 'not_null'), 'remove', 'noop'),
    mutation_finish(msg, resource_version, name='noop', nextBlock=None),
    db('remove', 'delete', 'msg_pin', 'affected', dict(id=b('pin.data.id'), row_version=b('pin.data.row_version'), **pin_scope)),
    one('remove'), shared_event('pin.updated', event_seq), *audit('pinDelete', msg, cid, event_seq),
    mutation_finish(msg, event_number)
], responses=dict(replay_yes=replayed, noop=mutation_response(msg, resource_version), finish=mutation_response(msg, event_number)))

pin_params = obj(dict(row=dict(type='object'), conversation_id=ident, actor_id=ident, next_seq=ident,
                      history_from_seq=ident, retention_days=dict(type=['string', 'null'])))
fragment('pin_current', pin_params, pin, [
    read('source', 'msg_message', 'public_id', dict(id=p('row.message_id'), conversation_id=p('conversation_id'))),
    exists('source'),
    call('visible', 'mark_visible_message', dict(message_id=b('source.data.public_id'), conversation_id=p('conversation_id'),
         participant_id=p('actor_id'), history_from_seq=p('history_from_seq'), next_seq=p('next_seq'), retention_days=p('retention_days')))
], dict(id=p('row.public_id'), message_id=b('source.data.public_id'), is_top=p('row.is_top', 'boolean_value')),
         transaction={**tx, 'mode': 'savepoint'})
fragment('pin_visible', pin_params, obj(dict(item=dict(anyOf=[pin, dict(type='null')]))), [
    call('item', 'pin_current', {k:p(k) for k in pin_params['properties']}, nextBlock=None, errorNextBlock='skip'),
    check('skip', t('error.code', cmp(missing)), 'POLICY_UNAVAILABLE')
], responses=dict(item=dict(item=b('item.result')), skip=dict(item=None)))
command('pinList', [
    call('facts', 'conversation_read_lock', dict(conversation_id=p('conversation_id'))),
    check('group', b('facts.result.conversation.kind', cmp('group'))),
    db('pins', 'list', 'msg_pin', 'datas', dict(conversation_id=cid), fields=['public_id', 'is_top', 'message_id'],
       orderBy=[dict(fieldName=k, direction='DESC') for k in ('is_top', 'id')], limit=5001),
    check('bounded', b('pins.datas.length', cmp(5000, 'le')), 'POLICY_UNAVAILABLE'),
    loop('visible', b('pins.datas'), 'pin_visible', dict(row=t('iteration.item'), conversation_id=cid, actor_id=actor,
         history_from_seq=b('facts.result.actor.history_from_seq'), next_seq=b('facts.result.conversation.next_seq'),
         retention_days=b('facts.result.policy.retention_days')), 5000, None)
], response=dict(items=b('visible.results',
        proc('array_filter', [obj(dict(item=dict(type='object'))), dict(maxItems=5000)]),
        proc('array_map', dict(projection='/item', maxItems=5000)))))

