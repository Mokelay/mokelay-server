"""Regenerate Messenger references and in-app alerts, without publishing."""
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


def audit(oper, target_id, convo, resource_version):
    return [random('audit_id'), create('audit', 'msg_audit',
            dict(public_id=b('audit_id.value'), tenant_id=tenant, actor_member_id=member,
                 conversation_id=convo, action=oper, request_id=t('traceId'),
                 details=dict(resource_id=target_id, version=resource_version), outcome='success'))]


cid = b('facts.result.conversation.id')
actor = b('facts.result.actor.id')
epoch = b('facts.result.actor.membership_version')

ids = {
    "mentionList": "b80b6c9e-d990-5c64-86d1-88f45dc7507d",
    "notificationList": "0af188c2-7171-5b38-9007-dc60cdea6ada",
    "urgentCreate": "04837857-5146-59c5-920b-ff286b3427d2",
    "urgentAck": "38d25a9c-52de-5694-b519-d3cb623d1024"
}
timestamp = dict(type='string', format='date-time')
urgent = obj(dict(id=uuid, message_id=uuid, recipient_id=uuid, last_sent_at=timestamp, acknowledged_at=timestamp),
             ['id', 'message_id', 'recipient_id', 'last_sent_at'])
urgents = dict(type='array', items=urgent, minItems=1, maxItems=20)
kinds = ['message', 'mention', 'urgent', 'thread', 'system']
alert = obj(dict(id=uuid, kind=dict(enum=kinds), conversation_id=uuid, message_id=uuid, seen=boolean))
cursor = dict(type=['string', 'null'], minLength=1, maxLength=4096)
limit = dict(type='integer', minimum=1, maximum=100)
page = obj(dict(items=dict(type='array', items=alert, maxItems=100), next_cursor=cursor))
commands = {}
for operation, uid in ids.items():
    name = ''.join('_' + c.lower() if c.isupper() else c for c in operation)
    listing = operation.endswith('List')
    header = {} if listing else {'Idempotency-Key': key}
    create_request = obj(dict(message_id=uuid, recipient_ids=dict(type='array', items=uuid, minItems=1, maxItems=20, uniqueItems=True)))
    body = obj({}) if listing else create_request if operation == 'urgentCreate' else obj(dict(urgent_id=uuid))
    query = dict(limit=limit, cursor=cursor) if listing else {}
    if operation == 'notificationList':
        query['kind'] = dict(enum=['all', *kinds])
    defaults = dict(limit=20, cursor=None, kind='all')
    fields = [dict(key=k, processors=[proc('default_value', [defaults[k], 'missing']), *([as_number] if k == 'limit' else [])])
              for k in query]
    request = dict(header=list(header), query=fields, body=list(body['properties']))
    inputs = obj(dict(header=obj(header), query=obj(query), body=body))
    if listing:
        params = dict(query=t('request.query'))
        command_in = obj(dict(query=obj(query)))
    else:
        params = dict(body=t('request.body'), key=t('request.header["Idempotency-Key"]'))
        command_in = obj(dict(body=body, key=key))
    many = operation == 'urgentCreate'
    result = page if listing else urgents if many else urgent
    commands[operation] = (name, command_in, obj(dict(items=urgents)) if many else result)
    endpoint = dict(schemaVersion=2, module='messenger', uuid=uid, alias=operation, method='GET' if listing else 'POST',
                    request=request, inputSchema=inputs, resultSchema=result, blocks=graph([call('command', name, params)]),
                    response=b('command.result.items' if many else 'command.result'))
    save(assets / 'apis' / ('messenger_' + name + '.json'), endpoint)
    contract(name.replace('_', '-') + '.request', inputs)
    contract(name.replace('_', '-') + '.response', result)


def command(operation, nodes, **kwargs):
    fragment(*commands[operation], nodes, transaction={**tx, 'retries': 3}, **kwargs)


# Keep scoped claims in the existing table. Only opaque public references and
# the time of this particular delivery are retained to distinguish a resend.
receipt = obj(dict(kind=dict(const='urgent'), id=uuid, items=urgents))
op = dict(enum=['urgentCreate', 'urgentAck'])
saved = obj(dict(saved=dict(const=True)))
begin_input = obj(dict(operation=op, target_key=uuid, key=key, request_hash=digest))
begin_result = dict(oneOf=[obj(dict(id=ident, state=dict(const='processing'), result=dict(type='null'))),
                           obj(dict(id=ident, state=dict(const='completed'), result=receipt))])
finish_input = obj(dict(id=ident, request_hash=digest, result=receipt))
contract('urgent-idempotency-result', receipt)
fragment('urgent_receipt_check', obj(dict(operation=op, target_key=uuid, result=receipt)), saved, [
    check('target', p('target_key', cmp(p('result.id'))), conflict),
    branch('ack', p('operation', cmp('urgentAck')), 'one', 'source'),
    check('one', p('result.items.length', cmp(1)), conflict),
    check('reference', p('result.items[0].id', cmp(p('target_key'))), conflict, nextBlock=None),
    check('source', p('result.items[0].message_id', cmp(p('target_key'))), conflict),
], dict(saved=True), transaction=None)

ttl = proc('datetime_normalize', dict(offsetSeconds=86400, precision='microsecond'))
bound = dict(**own, operation_id=p('operation'), target_key=p('target_key'), idempotency_key=p('key'))
row = b('row.data.id')
processing = dict(id=row, state='processing', result=None)
fragment('urgent_idempotency_begin', begin_input, begin_result, [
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
    call('validate', 'urgent_receipt_check', dict(operation=p('operation'), target_key=p('target_key'), result=b('row.data.result_json')))
], responses=dict(reset_one=processing, created_here_yes=processing,
                  validate=dict(id=row, state='completed', result=b('row.data.result_json'))))

fragment('urgent_idempotency_finish', finish_input, saved, [
    read('row', 'msg_idempotency', 'id operation_id target_key row_version expires_at',
         dict(id=p('id'), **own, request_hash=p('request_hash'), state='processing'), 'update'),
    exists('row', conflict), clock(),
    check('live', b('row.data.expires_at', cmp(b('clock.data.at'), 'gt', 'datetime')), conflict),
    call('validate', 'urgent_receipt_check', dict(operation=b('row.data.operation_id'),
                                                   target_key=b('row.data.target_key'), result=p('result'))),
    db('save', 'update', 'msg_idempotency', 'affected',
       dict(id=row, **own, request_hash=p('request_hash'), state='processing', row_version=b('row.data.row_version')),
       fields=dict(state='completed', result_json=p('result'), updated_at=b('clock.data.at'), row_version=b('row.data.row_version', inc()))),
    one('save', conflict)
], dict(saved=True))


def begin(operation, target, extra, proceed):
    return [
        call('hash', 'mutation_request_hash', dict(request=dict(body=p('body'), membership_version=epoch, **extra))),
        call('receipt', 'urgent_idempotency_begin', dict(operation=operation, target_key=target, key=p('key'),
                                                           request_hash=b('hash.result.hash'))),
        branch('replay', b('receipt.result.state', cmp('completed')), None, proceed)
    ]


def finish(target, items):
    return call('finish', 'urgent_idempotency_finish',
                dict(id=b('receipt.result.id'), request_hash=b('hash.result.hash'),
                     result=dict(kind='urgent', id=target, items=items)))


def effective(params):
    return call('visible', 'mark_visible_message', dict(message_id=params, conversation_id=cid, participant_id=actor,
              history_from_seq=b('facts.result.epoch.history_from_seq'), next_seq=b('facts.result.conversation.next_seq'),
              retention_days=b('facts.result.policy.retention_days')))


def event(kind, resource_id, resource_version, conv, actor_version, recipient):
    return call('event', 'append_event',
        dict(conversation_id=conv, resource_version=resource_version, event_type=kind,
             payload=dict(schema_version=1, audience='member', resource_id=resource_id,
                          **{field:recipient(field) for field in ('member_id', 'identity_tenant_id', 'membership_version')})),
        dict(fragmentUuid='messenger__private_event_owner', params=dict(conversation_id=conv, membership_version=actor_version)))


recipient = obj(dict(id=ident, public_id=uuid, member_id=ident, identity_tenant_id=ident, membership_version=ident))
action_params = dict(conversation_id=ident, message_id=uuid, actor_id=ident, membership_version=ident)
fragment('urgent_recipient', obj(dict(**action_params, conversation_public_id=uuid, recipient_id=uuid, next_seq=ident,
                                      retention_days=dict(type=['string', 'null']))), recipient, [
    read('member', 'msg_participant', 'id public_id identity_tenant_id member_id membership_version',
         dict(conversation_id=p('conversation_id'), public_id=p('recipient_id'), state='joined'), 'share'),
    exists('member', 'FORBIDDEN'),
    check('other', b('member.data.id', cmp(p('actor_id'), 'ne')), 'FORBIDDEN'),
    read('epoch', 'msg_membership_epoch', 'history_from_seq',
         dict(conversation_id=p('conversation_id'), participant_id=b('member.data.id'),
              membership_version=b('member.data.membership_version'), valid_to_version=None, left_at=None), 'share'),
    exists('epoch', 'FORBIDDEN'),
    step('identity', 'executeFragment', dict(fragmentUuid='organization__messenger_subject_facts', params={},
         readScope=dict(fragmentUuid='messenger__conversation_subject', params=dict(
             conversation_id=p('conversation_public_id'), participant_id=b('member.data.id')))), 'result'),
    call('visible', 'mark_visible_message', dict(message_id=p('message_id'), conversation_id=p('conversation_id'),
         participant_id=b('member.data.id'), history_from_seq=b('epoch.data.history_from_seq'),
         next_seq=p('next_seq'), retention_days=p('retention_days')))
], b('member.data'))

urgent_scope = dict(conversation_id=p('conversation_id'), message_id=p('message_pk'),
                    sender_participant_id=p('actor_id'), recipient_participant_id=p('recipient.id'))
urgent_fields = 'id public_id last_sent_at acknowledged_at row_version'
fragment('urgent_deliver', obj(dict(**action_params, recipient=recipient, message_pk=ident)), urgent, [
    read('old', 'msg_urgent', urgent_fields, urgent_scope, 'update'), clock(),
    branch('new', b('old.data', 'not_null', cmp(False)), 'uuid', 'cooldown'),
    random(), {**create('first', 'msg_urgent', dict(public_id=b('uuid.value'), **urgent_scope, last_sent_at=b('clock.data.at'))), 'nextBlock':'delivery'},
    check('cooldown', b('old.data.last_sent_at', proc('datetime_normalize', dict(offsetSeconds=60, precision='microsecond')),
                        cmp(b('clock.data.at'), 'le', 'datetime')), 'URGENT_COOLDOWN'),
    db('again', 'update', 'msg_urgent', 'affected', dict(id=b('old.data.id'), **urgent_scope, row_version=b('old.data.row_version')),
       fields=dict(last_sent_at=b('clock.data.at'), acknowledged_at=None, row_version=b('old.data.row_version', inc()), updated_at=b('clock.data.at'))),
    one('again'),
    read('delivery', 'msg_urgent', urgent_fields, urgent_scope, 'update'), exists('delivery'),
    event('urgent.created', b('delivery.data.public_id'), b('delivery.data.row_version'),
          p('conversation_id'), p('membership_version'), lambda name: p('recipient.' + name)),
    random('notice_id'),
    create('notice', 'msg_notification', dict(public_id=b('notice_id.value'), conversation_id=p('conversation_id'),
           message_id=p('message_pk'), recipient_participant_id=p('recipient.id'), kind='urgent',
           dedup_key=dict(template='{{blocks.event.outputs.result.id}}:{{params.recipient.public_id}}:urgent'))),
    call('push', 'push_enqueue', dict(notification_id=b('notice_id.value'), event_id=b('event.result.id'),
                       conversation_id=p('conversation_id'), identity_tenant_id=p('recipient.identity_tenant_id'),
                       member_id=p('recipient.member_id')))
], dict(id=b('delivery.data.public_id'), message_id=p('message_id'), recipient_id=p('recipient.public_id'),
        last_sent_at=b('delivery.data.last_sent_at')))

msg = p('body.message_id')
common = dict(conversation_id=cid, message_id=msg, actor_id=actor, membership_version=epoch)
command('urgentCreate', [
    read('target', 'msg_message', 'id conversation_id', dict(public_id=msg)), exists('target'),
    read('conversation', 'msg_conversation', 'public_id', dict(id=b('target.data.conversation_id'))), exists('conversation'),
    call('facts', 'personal_write_lock', dict(conversation_id=b('conversation.data.public_id'))),
    effective(msg),
    call('permission', 'pin_permission', dict(policy=b('facts.result.conversation.settings.urgent',
             proc('default_value',['all', 'missing'])), role=b('facts.result.actor.role'))),
    loop('recipients', p('body.recipient_ids'), 'urgent_recipient', dict(**common, conversation_public_id=b('conversation.data.public_id'),
         recipient_id=t('iteration.item'), next_seq=b('facts.result.conversation.next_seq'),
         retention_days=b('facts.result.policy.retention_days')), 20, 'hash'),
    *begin('urgentCreate', msg, dict(recipients=b('recipients.results')), 'send'),
    loop('send', b('recipients.results'), 'urgent_deliver', dict(**common, message_pk=b('visible.result.id'),
         recipient=t('iteration.item')), 20, 'audit_id'),
    *audit('urgentCreate', msg, cid, b('visible.result.version')),
    finish(msg,b('send.results'))
], responses=dict(replay_yes=dict(items=b('receipt.result.result.items')), finish=dict(items=b('send.results'))))

urgent_id = p('body.urgent_id')
acknowledged = dict(id=urgent_id, message_id=b('message.data.public_id'),
                    recipient_id=b('facts.result.actor.public_id'), last_sent_at=b('urgent.data.last_sent_at'),
                    acknowledged_at=b('ack.data.acknowledged_at'))
ack_where = dict(conversation_id=cid, public_id=urgent_id, recipient_participant_id=actor, message_id=b('visible.result.id'))
command('urgentAck', [
    read('target', 'msg_urgent', 'conversation_id message_id', dict(public_id=urgent_id)), exists('target'),
    read('conversation', 'msg_conversation', 'public_id', dict(id=b('target.data.conversation_id'))), exists('conversation'),
    call('facts', 'personal_write_lock', dict(conversation_id=b('conversation.data.public_id'))),
    read('message', 'msg_message', 'public_id', dict(id=b('target.data.message_id'), conversation_id=cid)), exists('message'),
    effective(b('message.data.public_id')),
    read('urgent', 'msg_urgent', urgent_fields+' sender_participant_id', ack_where, 'update'), exists('urgent'),
    read('recipient_epoch','msg_membership_epoch','joined_at',dict(conversation_id=cid,participant_id=actor,
          membership_version=epoch,valid_to_version=None,left_at=None),'share'),exists('recipient_epoch'),
    check('received_this_epoch',b('recipient_epoch.data.joined_at',cmp(b('urgent.data.last_sent_at'),'le','datetime'))),
    *begin('urgentAck', urgent_id, {}, 'already'),
    branch('already', b('urgent.data.acknowledged_at', 'not_null'), 'ack', 'clock'),
    clock(), db('mark', 'update', 'msg_urgent', 'affected', dict(**ack_where, row_version=b('urgent.data.row_version'), acknowledged_at=None),
        fields=dict(acknowledged_at=b('clock.data.at'), row_version=b('urgent.data.row_version', inc()), updated_at=b('clock.data.at'))),
    one('mark'), *audit('urgentAck', urgent_id, cid, b('urgent.data.row_version', inc())),
    read('sender', 'msg_participant', 'identity_tenant_id member_id membership_version', dict(id=b('urgent.data.sender_participant_id'),
         conversation_id=cid, state='joined'), 'share'),
    branch('current', b('sender.data', 'not_null'), 'sender_epoch', 'ack'),
    read('sender_epoch', 'msg_membership_epoch', 'joined_at', dict(conversation_id=cid, participant_id=b('urgent.data.sender_participant_id'),
         membership_version=b('sender.data.membership_version'), valid_to_version=None, left_at=None), 'share'),
    branch('active', b('sender_epoch.data', 'not_null'), 'same_epoch', 'ack'),
    branch('same_epoch', b('sender_epoch.data.joined_at', cmp(b('urgent.data.last_sent_at'), 'le', 'datetime')), 'event', 'ack'),
    event('urgent.acknowledged', urgent_id, b('urgent.data.row_version', inc()), cid, epoch, lambda name:b('sender.data.' + name)),
    read('ack', 'msg_urgent', 'acknowledged_at', ack_where, 'share'), exists('ack'),
    finish(urgent_id, [acknowledged])
], responses=dict(replay_yes={k:b('receipt.result.result.items[0].'+k) for k in acknowledged}, finish=acknowledged))


# Keyset pagination is bound to the requester's tenant, actor, login session,
# operation, filter and page size. No body text or asset URL is cached.
aad = dict(template='messenger.alert.v1:{{identity.tenantPublicId}}:{{identity.memberPublicId}}:{{identity.accountPublicId}}:{{identity.sessionPublicId}}:{{params.feed}}:{{params.kind}}:{{params.limit}}')
cursor_args = dict(feed=dict(enum=['mentionList','notificationList']), kind=dict(enum=['all',*kinds]), limit=limit, at=timestamp)
decrypt = step('decrypt', 'secretCrypto', dict(operation='decrypt', credentialRef='lark.messenger.cursor',
                     data=p('query.cursor'), aad=aad))
decrypt['outputs'] = ['value', 'valid']
fragment('alert_cursor_open', obj(dict(**cursor_args, query=dict(type='object'))), obj(dict(before=ident)), [
    branch('present', p('query.cursor', 'not_null'), 'decrypt', None),
    decrypt, check('valid', b('decrypt.valid'), 'CURSOR_INVALID'),
    call('claims', 'snapshot_cursor_claims', dict(value=b('decrypt.value')), errorNextBlock='invalid'),
    check('live', b('claims.result.claims.expires_at', cmp(p('at'), 'gt', 'datetime')), 'CURSOR_INVALID'),
    check('same_session', b('claims.result.claims.snapshot_id', cmp(t('identity.sessionPublicId'))), 'CURSOR_INVALID', nextBlock=None),
    check('invalid',False,'CURSOR_INVALID')
], responses=dict(present_no=dict(before='9223372036854775807'),same_session=dict(before=b('claims.result.claims.after')),invalid=dict(before='1')))
fragment('alert_cursor_seal', obj(dict(**cursor_args, rows=dict(type='array',items=dict(type='object'),maxItems=100))),
         obj(dict(cursor=cursor)), [
    call('claims', 'snapshot_cursor_encode', dict(v=2, snapshot_id=t('identity.sessionPublicId'), after=p('rows[0].id'),
                expires_at=p('at', proc('datetime_normalize', dict(offsetSeconds=900,precision='microsecond'))))),
    step('encrypt', 'secretCrypto', dict(operation='encrypt', credentialRef='lark.messenger.cursor',
                data=b('claims.result.value'), aad=aad), 'value')
], dict(cursor=b('encrypt.value')))

for operation in ['mentionList','notificationList']:
    mention = operation == 'mentionList'
    slug = 'mention' if mention else 'notification'
    participant = 'participant_id' if mention else 'recipient_participant_id'
    source = 'msg_' + slug
    row = obj(dict(row=dict(type='object')))
    active = [
        call('facts', 'conversation_read_lock', dict(conversation_id=p('row.conversation_public_id'))),
        check('actor', b('facts.result.actor.id', cmp(p('row.' + participant)))),
        check('epoch', b('facts.result.actor.membership_version',cmp(p('row.membership_version')))),
        read('record', source, 'public_id created_at' if mention else 'public_id kind seen_at created_at',
             dict(id=p('row.id'), conversation_id=cid, message_id=p('row.message_id'), **{participant:actor}), 'share'), exists('record'),
        read('current_epoch','msg_membership_epoch','joined_at',dict(conversation_id=cid,participant_id=actor,
             membership_version=epoch,valid_to_version=None,left_at=None),'share'),exists('current_epoch'),
        check('received_this_epoch',b('current_epoch.data.joined_at',cmp(b('record.data.created_at'),'le','datetime'))),
        effective(p('row.message_public_id')),
        check('source', b('visible.result.id', cmp(p('row.message_id')))),
    ]
    if mention:
        active += [read('notice', 'msg_notification', 'public_id seen_at', dict(conversation_id=cid,
                    message_id=p('row.message_id'), recipient_participant_id=actor, kind='mention'))]
    reference = dict(message_id=p('row.message_public_id'), conversation_id=p('row.conversation_public_id'))
    current = dict(id=b('record.data.public_id'), kind=b('record.data.kind'), seen=b('record.data.seen_at','not_null'), **reference)
    if mention:
        active.append(branch('projected', b('notice.data','not_null'),None,None))
        responses = dict(projected_yes=dict(id=b('notice.data.public_id'),kind='mention',seen=b('notice.data.seen_at','not_null'),**reference),
                         projected_no=dict(id=b('record.data.public_id'),kind='mention',seen=False,**reference))
    else:
        responses = dict(source=current)
    fragment(slug + '_active', row, alert, active, responses=responses,transaction={**tx,'mode':'savepoint'})
    fragment(slug + '_authorized', row, obj(dict(item=dict(anyOf=[alert,dict(type='null')]))), [
        call('item',slug+'_active',dict(row=p('row')),nextBlock=None,errorNextBlock='skip'),
        check('skip', t('error.code',proc('schema_check',dict(enum=[missing,'TENANT_FROZEN','FILE_UNAVAILABLE'])), 'not_null'),'POLICY_UNAVAILABLE')
    ], responses=dict(item=dict(item=b('item.result')),skip=dict(item=None)))
    filters = cond({'actor.identity_tenant_id':tenant,'actor.member_id':member,'actor.state':'joined'})
    filters.append(dict(group=False,fieldName='id',fieldValue=b('cursor.result.before'),conditionType='LT'))
    if not mention:
        filters.append(b('kind.result.condition'))
    relations = [dict(type='inner',table='feishu_admin.' + table,alias=alias,localField=field,foreignField='id',
                      fields=[dict(field=column, **{'as':name})])
                 for table,alias,field,column,name in [
         ('msg_participant','actor',participant,'membership_version','membership_version'),
         ('msg_conversation','conversation','conversation_id','public_id','conversation_public_id'),
         ('msg_message','message','message_id','public_id','message_public_id')]]
    fetch = db('page','page',source,None,fields=['id','message_id',participant],conditions=filters,relations=relations,
               orderBy=[dict(fieldName='id', direction='DESC')],page=1,pageSize=p('query.limit'))
    fetch['outputs'] = ['datas','hasNextPage']
    scope = dict(feed=operation,kind='mention' if mention else p('query.kind'),limit=p('query.limit'),at=b('clock.data.at'))
    delivered = b('visible.results', proc('array_filter',[obj(dict(item=dict(type='object'))),dict(maxItems=100)]),
                  proc('array_map',dict(projection='/item',maxItems=100)))
    command(operation, [
        call('session','auth__require_session'),clock(),
        call('cursor','alert_cursor_open',dict(query=p('query'),**scope)),
        *([] if mention else [call('kind','notification_filter',dict(kind=p('query.kind')))]),
        fetch, branch('nonempty', b('page.datas.length',cmp(0,'gt')), 'visible', None),
        loop('visible',b('page.datas'),slug+'_authorized',dict(row=t('iteration.item')),100,'more'),
        branch('more',b('page.hasNextPage'),'next',None),
        call('next','alert_cursor_seal',dict(**scope,rows=b('page.datas',proc('array_slice',[b('page.datas.length',proc('integer_add',-1)),1]))))
    ], responses=dict(nonempty_no=dict(items=[],next_cursor=None),more_no=dict(items=delivered,next_cursor=None),
                      next=dict(items=delivered,next_cursor=b('next.result.cursor'))))

fragment('notification_filter',obj(dict(kind=dict(enum=['all',*kinds]))),obj(dict(condition=dict(type='object'))),[
    branch('filter',p('kind',cmp('all')),None,None)
], responses=dict(filter_yes=dict(condition=dict(group=False,fieldName='id',fieldValue='0',conditionType='GT')),
                  filter_no=dict(condition=cond(dict(kind=p('kind')))[0])))


# One durable root per created message. A continuation uses the last participant
# PK, never an offset into a changing group. Bootstrap replays any earlier
# created event first. Checkpoints advance only across a contiguous durable log.
kind = 'messenger.notification'
invalid = 'NOTIFICATION_JOB_INVALID'
gap = 'NOTIFICATION_GAP'
natural = dict(type='string', pattern='^(0|[1-9][0-9]{0,18})$')
source = dict(conversation_id=ident, event_id=uuid, event_seq=ident)
payload = obj(dict(**source, after=natural))
envelope = obj(dict(payload=payload))
contract('notification.job', payload)
save(assets/'jobs'/ (kind + '.json'), dict(schemaVersion=1,module='messenger',kind=kind,trigger='event',
    inputContract='contracts/messenger/notification.job.json',fragmentUuid='messenger__alert_project',workerRole='default',
    outcomeField='job',retry=dict(maxAttempts=100,maxAgeSeconds=604800),lease=dict(seconds=60,renewSeconds=20),
    budget=dict(timeoutMs=30000,maxSteps=15000,maxItems=500)))

dedupe = dict(template='messenger.notification:{{params.payload.event_id}}:{{params.payload.after}}')
fragment('enqueue_notification',envelope,saved,[
    random(), db('insert','upsert','platform_job','uuid',idField='public_id',
         fields=dict(public_id=b('uuid.value'),kind=kind,tenant_id=tenant,source_event_id=p('payload.event_id'),
                     dedupe_key=dedupe,payload=p('payload'),max_attempts=100),
         conflictFields=['kind','dedupe_key'],conflictAction='doNothing')
],dict(saved=True),module='platformjobs')
fragment('alert_enqueue',obj(source),saved,[
    call('enqueue','platformjobs__enqueue_notification',dict(payload=dict(after='0',**{k:p(k) for k in source})))
],dict(saved=True))
fragment('notification_claim',envelope,saved,[
    check('kind',t('job.kind',cmp(kind)),invalid),check('phase',t('job.phase',cmp('commit')),invalid),
    check('role',t('job.workerRole',cmp('default')),invalid),clock(),
    read('current','platform_job','payload lease_until available_at',dict(
        public_id=t('job.publicId'),kind=kind,tenant_id=tenant,source_event_id=p('payload.event_id'),dedupe_key=dedupe,
        lease_owner=t('job.owner'),lease_token=t('job.token'),state='running')),
    exists('current',invalid),check('due',b('current.data.available_at',cmp(b('clock.data.at'),'le','datetime')),invalid),
    check('live',b('current.data.lease_until',cmp(b('clock.data.at'),'gt','datetime')),invalid),
    check('payload',p('payload','canonical_json',cmp(b('current.data.payload','canonical_json'))),invalid)
],dict(saved=True),module='platformjobs')

# Keep one notice per recipient and event. Mention takes priority over a thread
# subscription. A muted ordinary message remains visible in the notification
# centre but never creates a push job.
scope = dict(conversation_id=p('conversation_id'),participant_id=p('participant_id'))
flag = obj(dict(kind=dict(enum=['mention','thread','message'])))
fragment('alert_kind',obj(dict(conversation_id=ident,participant_id=ident,message=dict(type='object'))),flag,[
    read('mention','msg_mention','id',dict(**scope,message_id=p('message.id'))),
    branch('mentioned',b('mention.data','not_null'),None,'thread'),
    branch('thread',p('message.root_message_id','not_null'),'follow',None),
    read('follow','msg_thread_follow','id',dict(**scope,root_message_id=p('message.root_message_id'))),
    branch('following',b('follow.data','not_null'),None,None)
],responses=dict(mentioned_yes=dict(kind='mention'),thread_no=dict(kind='message'),
                 following_yes=dict(kind='thread'),following_no=dict(kind='message')))

recipient_job = obj(dict(conversation_id=ident,event_id=uuid,message=dict(type='object'),participant=dict(type='object')))
scope = dict(conversation_id=p('conversation_id'),participant_id=p('participant.id'))
projection = dict(conversation_id=p('conversation_id'),message_id=p('message.id'),recipient_participant_id=p('participant.id'),
                  kind=b('kind.result.kind'),dedup_key=dict(template='{{params.event_id}}:{{params.participant.public_id}}:{{blocks.kind.outputs.result.kind}}'))
fragment('alert_project_recipient',recipient_job,obj(dict(processed=dict(const=True))),[
    branch('sender',p('participant.id',cmp(p('message.sender_participant_id'))),None,'epoch'),
    read('epoch','msg_membership_epoch','valid_from_version history_from_seq',dict(**scope,
          membership_version=p('participant.membership_version'),valid_to_version=None,left_at=None),'share'),
    branch('current',b('epoch.data','not_null'),'existed',None),
    branch('existed',b('epoch.data.valid_from_version',cmp(p('message.member_set_version'),'le','integer')),'history',None),
    branch('history',b('epoch.data.history_from_seq',cmp(p('message.seq'),'le','integer')),'hidden',None),
    read('hidden','msg_hidden','id',dict(**scope,message_id=p('message.id')),'share'),
    branch('visible',b('hidden.data','not_null'),None,'personal'),
    read('personal','msg_personal_state','muted',dict(**scope,membership_version=p('participant.membership_version')),'share'),
    exists('personal',invalid),
    db('already','list','msg_notification','datas',fields=['id'],limit=1,conditions=[
        *cond(dict(conversation_id=p('conversation_id'),message_id=p('message.id'),recipient_participant_id=p('participant.id'))),
        dict(group=False,fieldName='kind',conditionType='IN',fieldValue=['message','mention','thread'])]),
    branch('duplicate',b('already.datas.length',cmp(0,'gt')),None,'kind'),
    call('kind','alert_kind',dict(**scope,message=p('message'))),random(),
    db('insert','upsert','msg_notification','uuid',idField='public_id',fields=dict(public_id=b('uuid.value'),**projection),
       conflictFields=['dedup_key'],conflictAction='doNothing'),
    read('notice','msg_notification','public_id',projection,'share'),exists('notice',invalid),
    branch('muted',b('personal.data.muted','boolean_value'),'direct','push'),
    branch('direct',b('kind.result.kind',cmp('mention')),'push',None),
    call('push','push_enqueue',dict(notification_id=b('notice.data.public_id'),event_id=p('event_id'),conversation_id=p('conversation_id'),
         member_id=p('participant.member_id'),identity_tenant_id=p('participant.identity_tenant_id')))
],dict(processed=True))

def comparison(field,op,value):
    return dict(group=False,fieldName=field,conditionType=op,fieldValue=value)


conv = p('payload.conversation_id')
seq = p('payload.event_seq')
event_id = p('payload.event_id')
current = dict(conversation_id=conv,consumer_name=kind)
last = b('checkpoint.data.last_event_seq')
target_seq = p('payload.event_seq')
event_range = [*cond(dict(conversation_id=conv)),comparison('event_seq','GT',last),comparison('event_seq','LT',target_seq)]
participants = db('page','page','msg_participant',None,fields=['id','public_id','membership_version','identity_tenant_id','member_id'],
                  conditions=[*cond(dict(conversation_id=conv,state='joined')),comparison('id','GT',p('payload.after'))],
                  page=1,pageSize=100,orderBy=[dict(fieldName='id',direction='ASC')])
participants['outputs']=['datas','hasNextPage']
outcome = obj(dict(job=dict(oneOf=[obj(dict(state=dict(const='success'))),
               obj(dict(state=dict(const='retry'),code=dict(const=gap),delaySeconds=dict(const=2)))])))
done = dict(job=dict(state='success'))
fragment('alert_next_page',obj(dict(payload=payload,tail=dict(type='array',items=dict(type='object'),minItems=1,maxItems=1))),saved,[
    call('next','platformjobs__enqueue_notification',dict(payload=dict(
         conversation_id=conv,event_id=event_id,event_seq=seq,after=p('tail[0].id'))))
],dict(saved=True))
fragment('alert_project',envelope,outcome,[
    call('claim','platformjobs__notification_claim',dict(payload=p('payload'))),
    read('source','msg_event','message_id',dict(conversation_id=conv,public_id=event_id,event_seq=seq,event_type='message.created'),'share'),
    exists('source',invalid),
    read('conversation','msg_conversation','id owner_tenant_id status next_seq',dict(id=conv),'share'),exists('conversation',invalid),
    random('marker'),
    db('acquire','upsert','msg_consumer_checkpoint','uuid',idField='public_id',
       fields=dict(public_id=b('marker.value'),**current,last_event_seq='0',last_event_id='00000000-0000-0000-0000-000000000000'),
       conflictFields=list(current),conflictAction='doNothing'),
    read('checkpoint','msg_consumer_checkpoint','id last_event_seq row_version',current,'update'),exists('checkpoint',invalid),
    branch('applied',b('checkpoint.data.last_event_seq',cmp(seq,'ge','integer')),None,'prior'),
    db('prior','list','msg_event','datas',fields=['event_seq','public_id'],
       conditions=[*event_range,*cond(dict(event_type='message.created'))],orderBy=[dict(fieldName='event_seq',direction='ASC')],limit=1),
    branch('wait',b('prior.datas.length',cmp(0,'gt')),'restore','range'),
    call('restore','alert_enqueue',dict(conversation_id=conv,event_id=b('prior.datas[0].public_id'),event_seq=b('prior.datas[0].event_seq')),nextBlock=None),
    db('range','count','msg_event','total',conditions=event_range),
    check('contiguous', b('checkpoint.data.last_event_seq',inc(b('range.total','canonical_json')),inc(),cmp(seq)),gap),
    clock(),
    read('message','msg_message','id sender_participant_id seq status sent_at member_set_version recalled_at expires_at root_message_id',
         dict(id=b('source.data.message_id'),conversation_id=conv,created_event_seq=seq),'share'),exists('message',invalid),
    branch('active',b('message.data.status',cmp('active')),'available','advance'),
    branch('available',b('message.data.recalled_at','not_null'),'advance','expires'),
    branch('expires',b('message.data.expires_at','not_null'),'future','policy'),
    branch('future',b('message.data.expires_at',cmp(b('clock.data.at'),'gt','datetime')),'policy','advance'),
    read('policy','msg_policy','retention_days',dict(tenant_id=b('conversation.data.owner_tenant_id'))),
    branch('known',b('policy.data','not_null'),'retention','page'),
    branch('retention',b('policy.data.retention_days','not_null'),'recent','page'),
    branch('recent',b('clock.data.at',proc('datetime_diff',dict(unit='days',**{'from':b('message.data.sent_at')})),
           cmp(b('policy.data.retention_days'),'lt','integer')),'page','advance'),
    participants,
    loop('project',b('page.datas'),'alert_project_recipient',dict(conversation_id=conv,event_id=event_id,
         message=b('message.data'),participant=t('iteration.item')),100,'more'),
    branch('more',b('page.hasNextPage'),'continuation','advance'),
    call('continuation','alert_next_page',dict(payload=p('payload'),tail=b('page.datas',
         proc('array_slice',[b('page.datas.length',proc('integer_add',-1)),1]))),nextBlock=None),
    db('advance','update','msg_consumer_checkpoint','affected',dict(**current,row_version=b('checkpoint.data.row_version'),last_event_seq=last),
       fields=dict(last_event_seq=seq,last_event_id=event_id,updated_at=b('clock.data.at'),row_version=b('checkpoint.data.row_version',inc()))),
    one('advance',invalid)
],responses=dict(applied_yes=done,restore=dict(job=dict(state='retry',code=gap,delaySeconds=2)),continuation=done,advance_one=done))

