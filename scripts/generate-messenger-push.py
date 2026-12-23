"""Generate the native-device commands and two-stage notification outbox."""
from messenger_dsl import (ROOT, F, DB, TX, ROOT_TX, UUID, ID, save, original, obj, t, p, eq, cond, node, branch,
                           call, check, exists, clock, read, graph, leaf, result, values)

def params(fields):
    return {key: t('params.'+key) for key in fields}


def random(key='uuid'):
    return node(key,'randomId',dict(format='uuid'),['value'])


def upsert(name,table,keys,**fields):
    return node(name,'upsert',dict(datasource=DB,table='feishu_admin.'+table,idField='public_id',fields=fields,
        conflictFields=keys.split(),conflictAction='doNothing'),['uuid'])


queued = obj({'queued':{'const':True}})
dispatch = dict(notification_id=UUID,event_id=UUID,conversation_id=ID,identity_tenant_id=ID,member_id=ID)
dispatch_payload = {k:dispatch[k] for k in ('notification_id','event_id','conversation_id')}
leaf('messenger__push_enqueue',dispatch,queued,[
    read('notification','msg_notification','id recipient_participant_id',[
        cond('public_id',t('params.notification_id')),cond('conversation_id',t('params.conversation_id'))]),
    exists('notification','PUSH_SOURCE_INVALID'),
    read('recipient','msg_participant','id',[
        cond('id',t('blocks.notification.outputs.data.recipient_participant_id')),cond('conversation_id',t('params.conversation_id')),
        cond('identity_tenant_id',t('params.identity_tenant_id')),cond('member_id',t('params.member_id'))]),
    exists('recipient','PUSH_SOURCE_INVALID'),
    call('dispatch','platformjobs__enqueue_push_dispatch',**params(dispatch_payload))
],dict(queued=True))
leaf('platformjobs__enqueue_push_dispatch',dispatch_payload,queued,[
    random(),upsert('enqueue','platform_job','kind dedupe_key',public_id=t('blocks.uuid.outputs.value'),
        kind='messenger.push_dispatch',tenant_id=t('identity.tenantId'),payload=params(dispatch_payload),max_attempts=10,
        source_event_id=t('params.notification_id'),dedupe_key=t('params.notification_id'))
],dict(queued=True))
save(ROOT/'contracts/messenger/push_dispatch.job.json', obj(dispatch_payload))


providers={'enum':['apns','fcm','huawei','xiaomi','oppo','vivo']}
environments={'enum':['production','sandbox']}
register=obj(dict(device_id=UUID,provider=providers,environment=environments,push_token=dict(type='string',minLength=1,maxLength=4096)))
remove=obj({'device_id':UUID})
delivery=original('messenger__delivery_ack')
mutation=delivery['resultSchema']
idem=delivery['inputSchema']['properties']['idempotency_key']
key_ref='lark.messenger.push.v1'
inc=p('integer_add',dict(representation='int64',addend='1'))
integer=p('integer_add',0)
now=t('blocks.clock.outputs.data.at')
identity=[cond('identity_tenant_id',t('identity.tenantId')),cond('member_id',t('identity.memberId')),cond('device_id',t('params.command.device_id'))]
operations=[('register','devicePushRegister','0e8e5232-93cb-5cce-8713-4678589a43f1',register),
            ('delete','devicePushDelete','5adae544-edfa-54e3-a32e-3d0d2d016a5c',remove)]


def update(name,table,where,**fields):
    return node(name,'update',dict(datasource=DB,table='feishu_admin.'+table,fields=fields,conditions=where),['affected'])


def changed(name):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),'VERSION_CONFLICT')


def value(path):
    return {'template':path}


def crypto(name,method,data,prefix):
    auth=value('lark.push.v1:{{identity.tenantId}}:'+':'.join('{{'+prefix+field+'}}' for field in
        ('member_id','device_id','context_id','provider','environment')))
    if method=='encrypt':
        auth=value('lark.push.v1:{{identity.tenantId}}:{{identity.memberId}}:{{params.command.device_id}}:{{identity.sessionPublicId}}:{{params.command.provider}}:{{params.command.environment}}')
    return node(name,'secretCrypto',dict(credentialRef=key_ref,operation=method,data=data,aad=auth),['value','valid'])


# A private operation domain keeps these versions independent from unrelated
# mutation schemas while sharing the bounded receipt reservation and CAS graph.
for short in ['idempotency_begin','idempotency_finish','receipt_check']:
    spec=original('messenger__mutation_'+short)
    spec['uuid']='messenger__push_'+short
    fields=spec['inputSchema']['properties']
    if 'operation' in fields:
        fields['operation']={'enum':[o[1] for o in operations]}
        fields['target_key']=UUID
    if short=='receipt_check':
        spec['blocks']=graph(spec['blocks'][-2:])
        spec['blocks'][-1]['nextBlock']=None
    if short=='idempotency_begin':
        spec['blocks']=graph(spec['blocks'][2:])
    for b in spec['blocks']:
        if b.get('inputs',{}).get('fragmentUuid')=='messenger__mutation_receipt_check':
            b['inputs']['fragmentUuid']='messenger__push_receipt_check'
    save(F/(spec['uuid']+'.json'),spec)

for short,operation,uid,schema in operations:
    leaf_id='messenger__device_push_'+short
    request=obj(dict(header=obj({'Idempotency-Key':idem}),query=obj({}),body=schema))
    api=dict(schemaVersion=2,module='messenger',uuid=uid,alias=operation,method='POST',
             request=dict(header=['Idempotency-Key'],query=[],body=[dict(key=k) for k in schema['required']]),
             inputSchema=request,resultSchema=mutation,blocks=graph([call('apply',leaf_id,
                command=t('request.body'),idempotency_key=t('request.header["Idempotency-Key"]'))]),response=result('apply'))
    save(ROOT/'apis'/('messenger_device_push_'+short+'.json'),api)
    save(ROOT/'contracts/messenger'/('device_push_'+short+'.request.json'),request)
    device=t('params.command.device_id')
    digest=t('params.command','canonical_json',p('digest','hex'))
    leaf(leaf_id,dict(command=schema,idempotency_key=idem),mutation,[
        call('device','auth__realtime_current_device'),
        check('native',eq('identity.credentialKind','bearer'),'DEVICE_MISMATCH'),
        check('same_device',eq('blocks.device.outputs.result.device_id',device),'DEVICE_MISMATCH'),
        call('receipt','messenger__push_idempotency_begin',operation=operation,target_key=device,
             request_hash=digest,key=t('params.idempotency_key')),
        branch('replay',eq('blocks.receipt.outputs.result.state','completed'),None,'apply'),
        call('apply','messenger__push_'+short+'_apply',command=t('params.command')),
        call('finish','messenger__push_idempotency_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=digest,
             result=dict(kind='mutation',value=result('apply')))
    ],responses={'replay_yes':dict(id=device,version=t('blocks.receipt.outputs.result.result.value.version')),
                 'finish':values('apply',['id','version'])},tx=ROOT_TX)
save(ROOT/'contracts/messenger/device_push.response.json',mutation)

leaf('messenger__push_channel',dict(matches={'type':'array'}),obj(dict(available={'const':True})),[
    check('available',eq('params.matches.length',1),'PUSH_PROVIDER_UNAVAILABLE')
],dict(available=True),tx=None)
device_id=t('params.command.device_id')
channel=value('{{params.command.provider}}:{{params.command.environment}}')
next_version=t('blocks.row.outputs.data.row_version',inc)
next_result=dict(id=device_id,version=t('blocks.row.outputs.data.row_version',inc,integer))
versioned=[*identity,cond('id',t('blocks.row.outputs.data.id')),cond('row_version',t('blocks.row.outputs.data.row_version'))]
binding=dict(context_id=t('identity.sessionPublicId'),provider=t('params.command.provider'),
             environment=t('params.command.environment'),token_ciphertext=t('blocks.seal.outputs.value'),key_ref=key_ref,active=True)
leaf('messenger__push_register_apply',dict(command=register),mutation,[
    call('channel','messenger__push_channel',matches=t('params.command.provider',p('env_value','larkPushChannels'),
        p('array_filter',{'const':channel}))),
    crypto('seal','encrypt',t('params.command.push_token'),''),
    random(),clock(),
    upsert('insert','msg_device_push','identity_tenant_id member_id device_id',public_id=t('blocks.uuid.outputs.value'),
        identity_tenant_id=t('identity.tenantId'),member_id=t('identity.memberId'),device_id=device_id,**binding),
    read('row','msg_device_push','id public_id row_version',identity,'update'),exists('row','VERSION_CONFLICT'),
    branch('fresh',eq('blocks.row.outputs.data.public_id',t('blocks.uuid.outputs.value')),None,'replace'),
    update('replace','msg_device_push',versioned,**binding,row_version=next_version,updated_at=now),changed('replace')
],responses={'fresh_yes':dict(id=device_id,version=1),'replace_one':next_result})
disabled=dict(active=False,token_ciphertext='',key_ref='')
leaf('messenger__push_delete_apply',dict(command=remove),mutation,[
    read('row','msg_device_push','id public_id row_version active',identity,'update'),
    branch('exists',t('blocks.row.outputs.data','not_null'),'active',None),
    branch('active',eq('blocks.row.outputs.data.active',True),'clock',None),clock(),
    update('deactivate','msg_device_push',versioned,**disabled,updated_at=now,row_version=next_version),changed('deactivate')
],responses={'exists_no':dict(id=device_id,version=1),'active_no':dict(id=device_id,version=t('blocks.row.outputs.data.row_version',integer)),
             'deactivate_one':next_result})

# The narrow revocation path can write the single session partition but
# never needs a grant to read binding rows, provider names, or ciphertext.
disable=node('disable','update',dict(datasource=DB,table='feishu_admin.msg_device_push',
    fields=dict(**disabled,updated_at=t('params.at')),increments={'row_version':'1'},
    conditions=[cond('identity_tenant_id',t('params.tenant_id')),cond('context_id',t('params.context_id')),cond('active',True)]),['affected'])
leaf('messenger__push_disable_session',dict(context_id=UUID,tenant_id=ID,at={'type':'string','format':'date-time'}),
     obj(dict(disabled={'type':'integer','minimum':0})),[disable],dict(disabled=t('blocks.disable.outputs.affected')))


def save_job(kind, **opts):
    save(ROOT/'jobs'/('messenger.'+kind+'.json'),dict(schemaVersion=1,module='messenger',kind='messenger.'+kind,
        trigger='command',workerRole='default',inputContract='contracts/messenger/'+kind+'.job.json',
        retry={'maxAttempts':10,'maxAgeSeconds':86400},lease={'seconds':60,'renewSeconds':20},
        budget={'timeoutMs':30000,'maxSteps':20000,'maxItems':1000},**opts))


save_job('push_dispatch',fragmentUuid='messenger__push_dispatch',
    tenantRouting=dict(policy='messenger.push.recipient',fragmentUuid='messenger__push_dispatch_route'))
payload=t('params.payload')
conversation=t('params.payload.conversation_id')
event=t('params.payload.event_id')
notification=t('params.payload.notification_id')
scope=obj(dict(member_id=ID,participant_id=ID,membership_version=ID))
routing=obj(dict(tenantId={'anyOf':[ID,{'type':'null'}]},scope={'anyOf':[scope,obj({})]}))
missing=dict(tenantId=None,scope={})
source_notification=[cond('public_id',notification),cond('conversation_id',conversation),cond('seen_at',None,'ISNULL')]
source_event=[cond('conversation_id',conversation),cond('public_id',event)]
source_member=[cond('id',t('blocks.notice.outputs.data.recipient_participant_id')),cond('conversation_id',conversation),
               cond('state','joined'),cond('joined_at',t('blocks.notice.outputs.data.created_at'),'LE')]


def available(key,next_node):
    return branch(key+'_visible',t('blocks.'+key+'.outputs.data','not_null'),next_node,None)


leaf('messenger__push_dispatch_route',dict(payload=obj(dispatch_payload)),routing,[
    check('job_kind',eq('job.kind','messenger.push_dispatch'),'PUSH_SOURCE_INVALID'),
    check('identity_phase',eq('job.phase','identity'),'PUSH_SOURCE_INVALID'),
    read('conversation','msg_conversation','id',[cond('id',conversation),cond('status','active')]),
    available('conversation','notice'),read('notice','msg_notification','recipient_participant_id created_at',source_notification),
    available('notice','event'),read('event','msg_event','id',source_event),available('event','recipient'),
    read('recipient','msg_participant','id identity_tenant_id member_id membership_version',source_member),
    available('recipient',None)
],responses={**{k+'_visible_no':missing for k in ['conversation','notice','event','recipient']},
    'recipient_visible_yes':dict(tenantId=t('blocks.recipient.outputs.data.identity_tenant_id'),
        scope=dict(member_id=t('blocks.recipient.outputs.data.member_id'),participant_id=t('blocks.recipient.outputs.data.id'),
                   membership_version=t('blocks.recipient.outputs.data.membership_version')))},tx=ROOT_TX)

push_payload=dict(**dispatch_payload,participant_id=ID,membership_version=ID,member_id=ID,binding_id=UUID,binding_version=ID,delivery_id=UUID)
save(ROOT/'contracts/messenger/push.job.json',obj(push_payload))
binding_item=obj(dict(public_id=UUID,row_version=ID))
leaf('messenger__push_dispatch',dict(payload=obj(dispatch_payload),scope=scope),queued,[
    check('commit_phase',eq('job.phase','commit'),'PUSH_SOURCE_INVALID'),
    read('notice','msg_notification','created_at',source_notification+[cond('recipient_participant_id',t('params.scope.participant_id'))]),
    exists('notice','PUSH_SOURCE_INVALID'),
    node('devices','list',dict(datasource=DB,table='feishu_admin.msg_device_push',
        fields=['public_id','row_version'],conditions=[cond('identity_tenant_id',t('identity.tenantId')),
            cond('member_id',t('params.scope.member_id')),cond('active',True),cond('updated_at',t('blocks.notice.outputs.data.created_at'),'LE')],
        orderBy=[dict(fieldName='id',direction='ASC')],limit=1001),['datas']),
    dict(uuid='fanout',type='controller',functionName='for_each_controller',inputs=dict(
        items=t('blocks.devices.outputs.datas'),fragmentUuid='messenger__push_queue_binding',maxItems=1000,
        params=dict(payload=payload,scope=t('params.scope'),binding=t('iteration.item'))),
        nodes=[dict(uuid='fanout_done',value='done',nextBlock=None)])
],dict(queued=True),tx=ROOT_TX)

destination=value('push:{{params.payload.notification_id}}:{{params.binding.public_id}}:{{params.binding.row_version}}')
leaf('messenger__push_queue_binding',dict(payload=obj(dispatch_payload),scope=scope,binding=binding_item),queued,[
    random(),clock(),upsert('delivery','msg_delivery_job','event_id destination_key',public_id=t('blocks.uuid.outputs.value'),
        conversation_id=conversation,event_id=event,destination_key=destination,next_attempt_at=now),
    read('queued','msg_delivery_job','public_id',[cond('event_id',event),cond('destination_key',destination),cond('conversation_id',conversation)],'update'),
    exists('queued','PUSH_SOURCE_INVALID'),
    call('schedule','platformjobs__enqueue_push',payload=dict(conversation_id=conversation,event_id=event,notification_id=notification,
        participant_id=t('params.scope.participant_id'),membership_version=t('params.scope.membership_version'),
        member_id=t('params.scope.member_id'),binding_id=t('params.binding.public_id'),
        binding_version=t('params.binding.row_version'),delivery_id=t('blocks.queued.outputs.data.public_id')))
],dict(queued=True))

delivery_id=t('params.payload.delivery_id')
leaf('platformjobs__enqueue_push',dict(payload=obj(push_payload)),queued,[
    random(),upsert('enqueue','platform_job','kind dedupe_key',public_id=t('blocks.uuid.outputs.value'),
        kind='messenger.push',tenant_id=t('identity.tenantId'),payload=payload,max_attempts=10,
        source_event_id=event,dedupe_key=delivery_id)
],dict(queued=True))
claim=original('platformjobs__media_context')
claim['uuid']='platformjobs__push_context'
claim['inputSchema']=obj(dict(payload=obj(push_payload)))
for block in claim['blocks']:
    if block.get('functionName')=='assert':
        block['inputs']['code']='PUSH_SOURCE_INVALID'
        if block['uuid']=='kind':block['inputs']['condition']=eq('job.kind','messenger.push')
    if block['uuid']=='job':
        for c in block['inputs']['conditions']:
            if c['fieldName']=='kind':c['fieldValue']='messenger.push'
        block['inputs']['conditions']+= [cond('dedupe_key',delivery_id),cond('source_event_id',event)]
save(F/'platformjobs__push_context.json',claim)

provider_result=obj(dict(state={'enum':['accepted','skipped','retry','invalid_token']},delivery_id=UUID))
save(ROOT/'contracts/messenger/push.receipt.json',provider_result)
save_job('push',fragmentUuid='messenger__push_commit',prepareFragmentUuid='messenger__push_prepare',outcomeField='job',
    receipt=dict(valuePath='prepared.result',contract='contracts/messenger/push.receipt.json',resourceVersionPath='payload.binding_version'))
binding_id=t('params.payload.binding_id')
binding_version=t('params.payload.binding_version')
member_id=t('params.payload.member_id')
recipient=t('params.payload.participant_id')
leaf('auth__push_session',dict(binding_id=UUID,binding_version=ID),obj(dict(valid={'type':'boolean'})),[
    node('proof','callDbFunction',dict(datasource=DB,functionName='feishu_admin.read_push_binding_session',
        args=[t('params.binding_id'),t('params.binding_version')],mode='read',fields=['binding_id'],limit=1),['data'])
],dict(valid=t('blocks.proof.outputs.data','not_null')))

device_where=[cond('public_id',binding_id),cond('row_version',binding_version),cond('identity_tenant_id',t('identity.tenantId')),
              cond('member_id',member_id),cond('active',True),cond('key_ref',key_ref)]
delivery_where=[cond('conversation_id',conversation),cond('public_id',delivery_id),cond('event_id',event),
    cond('destination_key',value('push:{{params.payload.notification_id}}:{{params.payload.binding_id}}:{{params.payload.binding_version}}'))]
fields=dict(member_id=ID,device_id=UUID,context_id=UUID,provider=providers,environment=environments,
            token_ciphertext={'type':'string','minLength':5,'maxLength':24000})
proof=obj(dict(target={'anyOf':[obj(fields),{'type':'null'}]}))
leaf('messenger__push_target',dict(payload=obj(push_payload)),proof,[
    call('lease','platformjobs__push_context',payload=payload),
    read('thread','msg_conversation','id',[cond('id',conversation),cond('status','active')]),
    available('thread','notice'),
    read('notice','msg_notification','recipient_participant_id created_at message_id',source_notification+[cond('recipient_participant_id',recipient)]),
    available('notice','event'),
    read('event','msg_event','id',source_event+[cond('expires_at',t('blocks.lease.outputs.result.at'),'GT')]),
    available('event','participant'),
    read('participant','msg_participant','id',source_member+[cond('member_id',member_id),cond('identity_tenant_id',t('identity.tenantId')),
        cond('membership_version',t('params.payload.membership_version'))]),
    available('participant','message'),
    read('message','msg_message','id',[cond('conversation_id',conversation),cond('id',t('blocks.notice.outputs.data.message_id')),cond('status','active')]),
    available('message','delivery'),
    read('delivery','msg_delivery_job','id',delivery_where+[cond('state','pending')]),
    available('delivery','binding'),
    read('binding','msg_device_push',' '.join(fields),device_where+[cond('updated_at',t('blocks.notice.outputs.data.created_at'),'LE')]),
    available('binding','auth'),
    call('auth','auth__push_session',binding_id=binding_id,binding_version=binding_version),
    branch('live',t('blocks.auth.outputs.result.valid'),None,None)
],responses={**{k+'_visible_no':dict(target=None) for k in ['thread','notice','event','participant','message','delivery','binding']},
             'live_no':dict(target=None),'live_yes':dict(target=t('blocks.binding.outputs.data'))})

prefix='blocks.lookup.outputs.result.target.'
prepared=obj(dict(result=provider_result))
def disposition(state):
    return dict(result=dict(state=state,delivery_id=delivery_id))


# Stable per-delivery identity across Worker leases. No message, account,
# conversation, tenant or notification content is sent to the provider.
leaf('messenger__push_prepare',dict(payload=obj(push_payload)),prepared,[
    check('phase',eq('job.phase','prepare'),'PUSH_SOURCE_INVALID'),
    call('lookup','messenger__push_target',payload=payload),
    branch('allowed',t('blocks.lookup.outputs.result.target','not_null'),'open',None),
    crypto('open','decrypt',t(prefix+'token_ciphertext'),prefix),
    check('authentic',t('blocks.open.outputs.valid'),'PUSH_TARGET_INVALID'),
    node('deliver','httpRequest',dict(targetRef=value('lark.push:{{'+prefix+'provider}}:{{'+prefix+'environment}}'),
        idempotencyKey=delivery_id,body=dict(delivery_id=delivery_id,token=t('blocks.open.outputs.value'),kind='sync')),
        ['status','errorCode','data']),
    branch('accepted',eq('blocks.deliver.outputs.status',202),'echo','rejected'),
    branch('rejected',eq('blocks.deliver.outputs.status',410),'echo_rejected',None),
    branch('echo_rejected',eq('blocks.deliver.outputs.data.delivery_id',delivery_id),None,None),
    branch('echo',eq('blocks.deliver.outputs.data.delivery_id',delivery_id),None,None)
],responses={'allowed_no':disposition('skipped'),'echo_yes':disposition('accepted'),'echo_no':disposition('retry'),
             'rejected_no':disposition('retry'),'echo_rejected_no':disposition('retry'),
             'echo_rejected_yes':disposition('invalid_token')},tx=None)

status_success=dict(job=dict(state='success'))
status_retry=dict(job=dict(state='retry',code='PUSH_PROVIDER_UNAVAILABLE',delaySeconds=15))
outcome=obj(dict(job={'oneOf':[obj(dict(state={'const':'success'})),obj(dict(state={'const':'retry'},
              code={'const':'PUSH_PROVIDER_UNAVAILABLE'},delaySeconds={'const':15}))]}))
version=t('blocks.delivery.outputs.data.row_version')
attempt=t('blocks.delivery.outputs.data.attempts',inc)
at_next=t('blocks.clock.outputs.data.at',p('datetime_normalize',{'offsetSeconds':15,'precision':'microsecond'}))


def finish(name,state,error=None):
    return [update(name,'msg_delivery_job',delivery_where+[cond('row_version',version)],state=state,attempts=attempt,
        row_version=t('blocks.delivery.outputs.data.row_version',inc),updated_at=now,lease_until=None,last_error=error,
        next_attempt_at=at_next if state=='pending' else now),dict(changed(name),nextBlock=None)]


leaf('messenger__push_commit',dict(payload=obj(push_payload),prepared=prepared),outcome,[
    check('phase',eq('job.phase','commit'),'PUSH_SOURCE_INVALID'),
    check('same',eq('params.prepared.result.delivery_id',delivery_id),'PUSH_RESULT_INVALID'),
    call('proof','messenger__push_target',payload=payload),
    read('delivery','msg_delivery_job','id row_version attempts state',delivery_where,'update'),
    exists('delivery','PUSH_SOURCE_INVALID'),clock(),
    branch('finished',eq('blocks.delivery.outputs.data.state','done'),None,'current'),
    branch('current',t('blocks.proof.outputs.result.target','not_null'),'state','skip'),
    branch('state',eq('params.prepared.result.state','accepted'),'accept','invalid'),
    branch('invalid',eq('params.prepared.result.state','invalid_token'),'disable','transient'),
    branch('transient',eq('params.prepared.result.state','retry'),'last','skip'),
    branch('last',eq('job.attempt',10),'dead','retry'),
    update('disable','msg_device_push',device_where,**disabled,updated_at=now,row_version=t('params.payload.binding_version',inc)),
    *finish('invalidated','done','PUSH_TOKEN_INVALID'),*finish('skip','done','PUSH_OBSOLETE'),
    *finish('accept','done'),*finish('retry','pending','PUSH_PROVIDER_UNAVAILABLE'),
    *finish('dead','dead','PUSH_PROVIDER_UNAVAILABLE')
],responses={**{name:status_success for name in ['finished_yes','invalidated_one','skip_one','accept_one']},
             'retry_one':status_retry,'dead_one':status_retry},tx=ROOT_TX)

