"""Rebuild the Auth/Messenger realtime fragments and transport schemas.

The Git JSON files are consumed directly by the release loader. Never generate
HTTP identifiers from file names or paths.
"""
import json
from pathlib import Path

from messenger_dsl import (ROOT, F, DB, TX, ROOT_TX, UUID, ID, save, original, obj, t, p, eq, cond, node, branch,
                           call, check, exists, clock, read, graph, leaf, result, values)

PROTOCOL = 'mokelay.messenger.v1.json'
PATH = '/api/messenger/v1/realtime'
API_ID = 'b8ac8a12-c8ed-5f3e-9a1d-5229765dafd1'


session = original('auth__require_session')['resultSchema']
binding = obj({**session['properties'], 'credentialKind': {'const': 'realtime'},
               'clientKind': {'enum': ['web', 'android', 'ios']}, 'sessionFamilyId': UUID,
               'deviceId': ID, 'devicePublicId': UUID, 'realtimeProtocol': {'const': PROTOCOL},
               'nativeClientId': {'type': ['string', 'null'], 'maxLength': 100}})
device = obj({'device_id': UUID})
params = {'context_id': UUID, 'member_id': ID, 'auth_version': ID, 'device_id': UUID, 'family': UUID}
proof = [cond('tenant_id', t('identity.tenantId')), cond('public_id', t('params.context_id')),
         cond('member_id', t('params.member_id')), cond('auth_version', t('params.auth_version')),
         cond('token_family_id', t('params.family')), cond('revoked_at', None, 'ISNULL')]
# Match Auth's lock order. The unlocked first read discovers candidate lock keys only.
fields = ' '.join(x for x in next(b for b in original('auth__require_native_session')['blocks']
                                  if b['uuid'] == 'session')['inputs']['fields'] if x != 'token_hash')
source = 'blocks.candidate.outputs.data.'
locked = 'blocks.session.outputs.data.'
device_proof = obj({'id': ID, 'public_id': UUID})
leaf('auth__realtime_browser', {'id': ID, 'public_id': UUID}, device_proof, [
    read('row', 'browser_session', 'id public_id expires_at', [
        cond('id', t('params.id')), cond('public_id', t('params.public_id')), cond('revoked_at', None, 'ISNULL')]),
    exists('row'), clock(),
    check('live', t('blocks.row.outputs.data.expires_at', p('compare', {
        'operator': 'gt', 'type': 'datetime', 'value': t('blocks.clock.outputs.data.at')}))),
], {'id': t('blocks.row.outputs.data.id'), 'public_id': t('blocks.row.outputs.data.public_id')})

leaf('auth__realtime_native', {'id': ID, 'public_id': UUID, 'member': ID,
                               'client': {'type': 'string', 'maxLength': 100}, 'kind': {'enum': ['ios','android']}},
     device_proof, [
         read('row', 'managed_device', 'id public_id trust_status platform', [
             cond('tenant_id', t('identity.tenantId')), cond('id', t('params.id')),
             cond('public_id', t('params.public_id')), cond('member_id', t('params.member')),
             cond('platform', t('params.kind'))]),
         exists('row', 'DEVICE_MISMATCH'),
         check('unblocked', t('blocks.row.outputs.data.trust_status', p('compare', {
             'operator': 'ne', 'type': 'strict', 'value': 'blocked'})), 'DEVICE_BLOCKED'),
         call('client', 'auth__native_client', client_id=t('params.client')),
         check('platform', eq('blocks.client.outputs.result.client.platform', t('params.kind')), 'DEVICE_MISMATCH')
     ], {'id': t('blocks.row.outputs.data.id'), 'public_id': t('blocks.row.outputs.data.public_id')})

session_conditions = [*proof, cond('id', t(source + 'id')), cond('tenant_account_id', t(source + 'tenant_account_id')),
                      cond('client_kind', t(source + 'client_kind'))]
common = original('auth__require_native_session')['response']
common = {key: value for key, value in common.items() if key in session['properties']}
common.update(credentialKind='realtime', clientKind=t(locked+'client_kind'), sessionFamilyId=t(locked+'token_family_id'),
              realtimeProtocol=PROTOCOL, nativeClientId=t(locked+'native_client_id'))
for web in [True, False]:
    name = 'auth__realtime_' + ('web' if web else 'mobile')
    device_block = (call('device', 'auth__realtime_browser', id=t(source+'browser_session_id'), public_id=t('params.device_id'))
                    if web else call('device', 'auth__realtime_native', id=t(source+'device_id'), public_id=t('params.device_id'),
                                     member=t('params.member_id'), client=t(source+'native_client_id'), kind=t(source+'client_kind')))
    device_fields = [cond('browser_session_id' if web else 'device_id', t('blocks.device.outputs.result.id'))]
    if not web:
        device_fields.append(cond('native_client_id', t(source+'native_client_id')))
    leaf(name, params, binding, [
        call('tenant', 'organization__require_active_tenant'),
        read('candidate', 'login_session', 'id tenant_account_id client_kind browser_session_id device_id native_client_id',
             [*proof, cond('client_kind', ['web'] if web else ['ios','android'], 'IN')], None),
        exists('candidate'), *([device_block] if web else []),
        read('account', 'tenant_account', 'id public_id auth_version', [
            cond('id', t(source+'tenant_account_id')), cond('tenant_id', t('identity.tenantId')),
            cond('member_id', t('params.member_id')), cond('status', 'active'), cond('auth_version', t('params.auth_version'))]),
        exists('account'), call('member', 'organization__require_active_member', memberId=t('params.member_id')),
        *([] if web else [device_block]),
        read('session', 'login_session', fields, [*session_conditions, *device_fields]), exists('session'),
        call('policy', 'auth__session_policy', session=t('blocks.session.outputs.data')),
        clock(), *[check('check_'+field, t(locked+field, p('compare', {
            'operator': 'gt', 'type': 'datetime', 'value': t('blocks.clock.outputs.data.at')})))
                   for field in ['expires_at','idle_expires_at','absolute_expires_at']],
        *([call('live_browser','auth__realtime_browser', id=t(source+'browser_session_id'), public_id=t('params.device_id'))] if web else [])
    ], {**common, 'deviceId': t('blocks.device.outputs.result.id'), 'devicePublicId': t('blocks.device.outputs.result.public_id')})

leaf('auth__realtime_binding', params, binding, [
    read('plan', 'login_session', 'client_kind', proof, None), exists('plan'),
    branch('kind', eq('blocks.plan.outputs.data.client_kind','web'), 'web','mobile'),
    *[{**call(name, 'auth__realtime_'+name, **{k:t('params.'+k) for k in params}), 'nextBlock': None}
      for name in ['web','mobile']]
], responses={name:values(name, binding['properties']) for name in ['web','mobile']})

leaf('auth__realtime_revalidate', {}, binding, [
    check('kind', eq('identity.credentialKind','realtime')),
    check('protocol', eq('identity.realtimeProtocol',PROTOCOL)),
    call('verified','auth__realtime_binding', context_id=t('identity.sessionPublicId'), member_id=t('identity.memberId'),
         auth_version=t('identity.authVersion'), device_id=t('identity.devicePublicId'), family=t('identity.sessionFamilyId')),
    *[check('same_'+key, eq('blocks.verified.outputs.result.'+key,t('identity.'+key)))
      for key in ['tenantId','tenantPublicId','accountId','accountPublicId','sessionId','memberPublicId',
                  'clientKind','deviceId','nativeClientId','authLevel']]
], values('verified',binding['properties']))

is_ws = t('identity.credentialKind', p('default_value', ['cookie','missing']), p('equals','realtime'))
leaf('auth__messenger_session', {}, session, [
    branch('channel', is_ws, 'ws', 'http'),
    {**call('ws', 'auth__realtime_revalidate'), 'nextBlock': None},
    call('http', 'auth__require_session')
], responses={name:values(name,session['properties']) for name in ['ws','http']})
leaf('auth__realtime_current_device', {}, device, [
    call('session', 'auth__messenger_session'),
    branch('web', eq('identity.credentialKind','cookie'), None, None)
], responses={'web_yes':{'device_id':t('browser.publicId')}, 'web_no':{'device_id':t('identity.devicePublicId')}})


# One receipt per exact session/command/key. No bearer material in result_json.
idem_key = {'type':'string','minLength':8,'maxLength':128}
receipt = original('messenger__idempotency_begin')
byname = {b['uuid']:b for b in receipt['blocks']}
for item in [byname['claim']['inputs']['fields'], *byname['row']['inputs']['conditions']]:
    if 'operation_id' in item:
        item['operation_id'] = 'realtimeTicket'
        item['target_key'] = t('identity.sessionPublicId')
        item['state'] = 'completed'
    elif item.get('fieldName') == 'operation_id':
        item['fieldValue'] = 'realtimeTicket'
    elif item.get('fieldName') == 'target_key':
        item['fieldValue'] = t('identity.sessionPublicId')
byname['row']['nextBlock'] = 'after_lock'
byname['reset']['inputs']['fields']['state'] = 'completed'
byname['hash']['nextBlock'] = 'duplicate'
def fresh(value):
    return json.loads(json.dumps(value).replace('blocks.clock.outputs.data.at','blocks.after_lock.outputs.data.at'))
leaf('messenger__ticket_receipt', {'key': idem_key, 'hash':{'type':'string','pattern':'^[a-f0-9]{64}$'}},
     obj({'id':ID}), [
         byname['clock'], byname['uuid'], byname['claim'], byname['row'], clock('after_lock'),
         byname['exists'], byname['new'], fresh(byname['expired']), fresh(byname['reset']), byname['reset_one'],
         byname['hash'], check('duplicate', False, 'TICKET_ALREADY_ISSUED')
     ], {'id':t('blocks.row.outputs.data.id')})

envelope = {'tenant':ID,'family':UUID,'nonce':{'type':'string','pattern':'^[A-Za-z0-9_-]{43}$'}}
ticket = {'type':'string','minLength':32,'maxLength':512,'pattern':'^v1[.][A-Za-z0-9_-]+$'}
mac = {'type':'string','pattern':'^[A-Za-z0-9_-]{43}$'}
connection = obj({'ticket':ticket,'expires_at':{'type':'string','format':'date-time'},
                  'protocol':{'const':PROTOCOL},'ws_path':{'const':PATH}})
leaf('messenger__ticket_claims', envelope, obj({'value':{'type':'string','maxLength':240}}), [],
     {'value':t('params','canonical_json')}, tx=None)
leaf('messenger__ticket_decode', {'value':{'type':'string','maxLength':240}}, obj({'claims':obj(envelope)}), [],
     {'claims':t('params.value','json_parse',p('schema_check',obj(envelope)))}, tx=None)
leaf('messenger__ticket_digest', {'device_id': UUID}, obj({'value':{'type':'string','pattern':'^[a-f0-9]{64}$'}}), [],
     {'value':t('params','canonical_json',p('digest','hex'))}, tx=None)
def crypto(name, action, data):
    is_mac = action == 'hmac'
    return node(name, 'secretCrypto', dict(credentialRef='lark.messenger.ticket.' + ('hash' if is_mac else 'route'),
            operation=action, data=data, **({} if is_mac else {'aad':PROTOCOL})), ['value','valid'])


def hmac(path):
    return crypto('hash','hmac',{'template':PROTOCOL+':{{'+path+'}}'})


at = t('blocks.clock.outputs.data.at')
expiry = t('blocks.clock.outputs.data.at',p('datetime_normalize',{'offsetSeconds':60,'precision':'microsecond'}))
leaf('messenger__realtime_ticket', {'device_id':UUID,'idempotency_key':idem_key}, connection, [
    call('device','auth__realtime_current_device'),
    check('matches',eq('blocks.device.outputs.result.device_id',t('params.device_id')),'DEVICE_MISMATCH'),
    call('family','auth__realtime_family'),
    call('digest','messenger__ticket_digest',device_id=t('params.device_id')),
    call('receipt','messenger__ticket_receipt',key=t('params.idempotency_key'),hash=t('blocks.digest.outputs.result.value')),
    node('nonce','randomId',dict(format='token',bytes=32,encoding='base64url'),['value']),
    call('claims','messenger__ticket_claims',tenant=t('identity.tenantId'),family=t('blocks.family.outputs.result.id'),
         nonce=t('blocks.nonce.outputs.value')),
    crypto('seal','encrypt',t('blocks.claims.outputs.result.value')),
    hmac('blocks.seal.outputs.value'),
    node('row_uuid','randomId',{'format':'uuid'},['value']), clock(),
    node('insert','create',dict(datasource=DB,table='feishu_admin.msg_connection_ticket',idField='public_id',fields={
        'public_id':t('blocks.row_uuid.outputs.value'),'device_id':t('params.device_id'),
        'context_id':t('identity.sessionPublicId'),'identity_tenant_id':t('identity.tenantId'),
        'member_id':t('identity.memberId'),'auth_version':t('identity.authVersion'),'ticket_hash':t('blocks.hash.outputs.value'),
        'created_at':at,'updated_at':at,'expires_at':expiry}),['uuid'])
], {'ticket':t('blocks.seal.outputs.value'),'expires_at':expiry,'protocol':PROTOCOL,'ws_path':PATH},tx=ROOT_TX)
leaf('auth__realtime_family', {}, obj({'id':UUID}), [
    read('session','login_session','token_family_id',[
        cond('id',t('identity.sessionId')),cond('public_id',t('identity.sessionPublicId')),
        cond('tenant_id',t('identity.tenantId')),cond('tenant_account_id',t('identity.accountId')),
        cond('member_id',t('identity.memberId')),cond('generation',t('identity.sessionGeneration')),
        cond('auth_version',t('identity.authVersion')),cond('revoked_at',None,'ISNULL')]), exists('session')
], {'id':t('blocks.session.outputs.data.token_family_id')})
leaf('messenger__realtime_ticket_route', {'ticket':ticket}, obj({'tenantId':ID,'family':UUID,'ticket_hash':mac}), [
    crypto('open','decrypt',t('params.ticket')),check('valid',t('blocks.open.outputs.valid'),'UNAUTHENTICATED'),
    call('parsed','messenger__ticket_decode',value=t('blocks.open.outputs.value')), hmac('params.ticket')
], {'tenantId':t('blocks.parsed.outputs.result.claims.tenant'),'family':t('blocks.parsed.outputs.result.claims.family'),
    'ticket_hash':t('blocks.hash.outputs.value')},tx=None)
lookup = [cond('identity_tenant_id',t('identity.tenantId')),cond('ticket_hash',t('params.ticket_hash'))]
key_fields = ['id','public_id','context_id','device_id','member_id','auth_version','row_version']
ticket_fields = ' '.join([*key_fields,'expires_at','consumed_at'])
leaf('messenger__realtime_authenticate', {'ticket_hash':mac,'family':UUID,'device_id':UUID}, binding, [
    read('candidate','msg_connection_ticket',ticket_fields,lookup,None), exists('candidate','UNAUTHENTICATED'),
    check('device',eq(source+'device_id',t('params.device_id')),'DEVICE_MISMATCH'),
    call('verified','auth__realtime_binding',context_id=t(source+'context_id'),device_id=t('params.device_id'),
         member_id=t(source+'member_id'),auth_version=t(source+'auth_version'),family=t('params.family')),
    read('row','msg_connection_ticket',ticket_fields,lookup,'update'), exists('row','UNAUTHENTICATED'),
    check('unused',eq('blocks.row.outputs.data.consumed_at',None),'TICKET_ALREADY_CONSUMED'),
    *[check('same_'+field,eq('blocks.row.outputs.data.'+field,t(source+field)),'UNAUTHENTICATED')
      for field in key_fields],
    clock(),check('live',t('blocks.row.outputs.data.expires_at',p('compare',{
        'type':'datetime','operator':'gt','value':at})),'TICKET_EXPIRED'),
    node('consume','update',dict(datasource=DB,table='feishu_admin.msg_connection_ticket',
        fields={'consumed_at':at,'updated_at':at,'row_version':t('blocks.row.outputs.data.row_version',
                    p('integer_add',{'representation':'int64','addend':'1'}))},
        conditions=[*lookup,cond('id',t(source+'id')),cond('row_version',t(source+'row_version')),
                    cond('consumed_at',None,'ISNULL'),cond('expires_at',at,'GT')]),['affected']),
    check('exactly_one',eq('blocks.consume.outputs.affected',1),'TICKET_ALREADY_CONSUMED')
], values('verified',binding['properties']), tx=ROOT_TX)
api = dict(schemaVersion=2,module='messenger',uuid=API_ID,alias='realtimeTicket',method='POST',
           request={'header':['Idempotency-Key'],'query':[],'body':[{'key':'device_id'}]},
           inputSchema=obj({'header':obj({'Idempotency-Key':idem_key}),'query':obj({}),'body':device}),
           resultSchema=connection,blocks=graph([call('issue','messenger__realtime_ticket',
             device_id=t('request.body.device_id'),idempotency_key=t('request.header["Idempotency-Key"]'))]),
           response=result('issue'))
save(ROOT / 'apis/messenger_realtime_ticket.json', api)
for name,schema in [('realtime_ticket.request',api['inputSchema']),('realtime_ticket.response',connection),
                    ('realtime_principal',binding)]:
    save(ROOT / 'contracts/messenger' / (name+'.json'),schema)


# One self-contained schema per published protocol frame, retaining only local
# references transitively needed by this frame.
def collect_refs(value, defs, selected):
    if isinstance(value, list):
        for child in value:
            collect_refs(child, defs, selected)
    elif isinstance(value, dict):
        if '$ref' in value:
            key = value['$ref'].split('/')[-1]
            if key not in selected:
                selected[key] = defs[key]
                collect_refs(selected[key],defs,selected)
        for child in value.values():
            collect_refs(child,defs,selected)


def generate_frames():
    source = Path(__file__).resolve().parents[4] / 'mokelay-lark-workspace/design/messenger/tech-doc/api/realtime.schema.json'
    contracts = json.loads(source.read_text())
    defs = contracts['$defs']
    fragments = {'authenticate':'messenger__realtime_authenticate','message.send':'messenger__message_send',
                 'delivery.ack':'messenger__delivery_ack','read.update':'messenger__read_update',
                 'session.resume':'messenger__sync_batch','ping':'messenger__realtime_ping'}
    frames = []
    for ref in contracts['oneOf']:
        entry = defs[ref['$ref'].split('/')[-1]]
        name = entry['properties']['type']['enum'][0]
        selected = {}
        collect_refs(entry, defs, selected)
        # Combined documentation prefixes each frame's definitions to prevent
        # name collisions. Stand-alone assets retain the original local names.
        def local_refs(value):
            if isinstance(value, list):
                return [local_refs(v) for v in value]
            if isinstance(value, dict):
                return {k: '#/$defs/' + local[v.split('/')[-1]] if k == '$ref' else local_refs(v)
                        for k,v in value.items()}
            return value
        local = {key: key.split('_',1)[1] if key.startswith('Ws') and '_' in key else key for key in selected}
        if len(set(local.values())) != len(local):
            raise ValueError('Ambiguous local schema definitions in frame '+name)
        schema = {'$schema':contracts['$schema'],**local_refs(entry),
                  **({'$defs':{local[key]:local_refs(v) for key,v in selected.items()}} if selected else {})}
        path = 'contracts/messenger/realtime/' + name + '.json'
        save(ROOT / path, schema)
        frames.append(dict(type=name, direction='in' if name in fragments else 'out', contract=path,
                           **({'fragmentUuid':fragments[name]} if name in fragments else {}),
                           persistent=name in ['event','message.send','delivery.ack','message.persisted','read.update','read.state']))
    save(ROOT / 'ws/messenger.json', dict(schemaVersion=1,module='messenger',path=PATH,protocol=PROTOCOL,
         authenticateFragment=fragments['authenticate'],frames=frames,
         limits={'maxFrameBytes':196608,'maxBufferedBytes':1048576,'authenticationTimeoutMs':5000}))


leaf('messenger__realtime_ping', {'nonce':{'type':'string','maxLength':64}},
     obj({'nonce':{'type':'string','maxLength':64}}), [call('verify','auth__realtime_revalidate')],
     {'nonce':t('params.nonce')}, tx=ROOT_TX)
generate_frames()

