"""Bind the existing encrypted terminal syncSnapshot.cursor to WS discovery.

This generator owns only the internal realtime discovery fragments. Public
frame contracts and ordinary HTTP cursor semantics remain unchanged.
"""
from messenger_dsl import DB, ID, ROOT_TX, UUID, branch, call, check, clock, cond, eq, exists, leaf, node, obj, original, p, read, t

SYNC='SYNC_REQUIRED'
SEQ=dict(type='string',pattern='^(0|[1-9][0-9]{0,18})$')
AT=dict(type='string',format='date-time')
BOOL=dict(type='boolean')
LIMIT=dict(type='integer',minimum=1,maximum=100)
HASH=dict(type='string',pattern='^[a-f0-9]{64}$')
OPEN=original('messenger__sync_cursor_open')
CURSOR=OPEN['inputSchema']['properties']['cursor']
CLAIMS=OPEN['resultSchema']
IDENTITY=[cond('identity_tenant_id',t('identity.tenantId')),cond('member_id',t('identity.memberId'))]
NUM=p('integer_add',0)
NOW=t('blocks.clock.outputs.data.at')
ITEMS=16


def loop(name,path,fragment,maximum,params,target):
    return dict(uuid=name,type='controller',functionName='for_each_controller',
                inputs=dict(items=t(path),fragmentUuid=fragment,params=params,maxItems=maximum),
                nodes=[dict(uuid=name+'_done',value='done',nextBlock=target)])


def cmp(path,op,kind,value):
    return t(path,p('compare',dict(operator=op,type=kind,value=value)))


def add(value):
    return p('integer_add',dict(representation='int64',addend=value))


def guard(name):
    return call(name,'auth__realtime_revalidate')


# Page size participates in the exact authenticated associated data of the
# existing cursor. The WS frame deliberately has no client-supplied page size.
# Query only live sizes owned by this session and filter, bounded to 1..100.
sizes=dict(type='array',items=obj(dict(page_size=ID,active=ID)),maxItems=100)
leaf('messenger__realtime_discovery_limits',dict(hash=HASH),obj(dict(sizes=sizes)),[
    guard('session'),clock(),
    node('sizes','aggregate',dict(datasource=DB,table='feishu_admin.msg_list_snapshot',metrics=[{'operation':'count','as':'active'}],
        groupBy=['page_size'],maxGroups=100,conditions=[*IDENTITY,cond('account_id',t('identity.accountId')),
          cond('session_id',t('identity.sessionId')),cond('context_id',t('identity.sessionPublicId')),
          cond('auth_version',t('identity.authVersion')),cond('filter_hash',t('params.hash')),
          cond('expires_at',NOW,'GT'),cond('page_size',1,'GE'),cond('page_size',100,'LE')]),['datas'])],
    dict(sizes=t('blocks.sizes.outputs.datas')),tx=ROOT_TX)

match=obj(dict(valid=BOOL,limit=LIMIT,claims=dict(anyOf=[CLAIMS,dict(type='null')])))
attempt=call('open','messenger__sync_cursor_open',hash=t('params.hash'),cursor=t('params.cursor'),limit=t('params.limit'))
leaf('messenger__realtime_discovery_try',dict(cursor=CURSOR,hash=HASH,limit=LIMIT),match,[
        {**attempt,'nextBlock':None,'errorNextBlock':'invalid'},
        check('invalid',eq('error.code',SYNC),SYNC)],
     responses=dict(open=dict(valid=True,limit=t('params.limit'),claims=t('blocks.open.outputs.result')),
                    invalid=dict(valid=False,limit=t('params.limit'),claims=None)),tx=None)
leaf('messenger__realtime_discovery_match',dict(matches=dict(type='array',items=match,maxItems=100)),
     obj(dict(claims=CLAIMS,limit=LIMIT)),[check('unique',eq('params.matches.length',1),SYNC)],
     dict(claims=t('params.matches[0].claims'),limit=t('params.matches[0].limit')),tx=None)

cursor=t('params.cursor')
digest=t('blocks.hash.outputs.result.hash')
reference='blocks.match.outputs.result.'
leaf('messenger__realtime_discovery_open',dict(cursor=CURSOR),obj(dict(after=SEQ)),[
    call('hash','messenger__list_filter_hash',filter='all',label_id=None),
    call('limits','messenger__realtime_discovery_limits',hash=digest),
    loop('try_sizes','blocks.limits.outputs.result.sizes','messenger__realtime_discovery_try',100,
         dict(cursor=cursor,hash=digest,limit=t('iteration.item.page_size',NUM)),'match'),
    call('match','messenger__realtime_discovery_match',matches=t('blocks.try_sizes.outputs.results',
          p('array_filter',dict(type='object',properties=dict(valid={'const':True}),required=['valid'])))),
    call('page','messenger__sync_snapshot_page',snapshot_id=t(reference+'claims.snapshot_id'),filter_hash=digest,
         limit=t(reference+'limit'),after=t(reference+'claims.after'),expires_at=t(reference+'claims.expires_at')),
    check('terminal',eq('blocks.page.outputs.result.rows.length',0),SYNC),
    check('complete',eq('blocks.page.outputs.result.more',False),SYNC)],
    dict(after=t('blocks.page.outputs.result.discovery_seq')),tx=None)

# The per-account allocator and event vector are read together. Gaps, including
# an entirely purged tail, require a fresh snapshot. No event body is fetched.
event=obj(dict(discovery_seq=ID,conversation_public_id=UUID,membership_version=ID,kind=dict(type='string'),expires_at=AT))
rows=dict(type='array',items=event,maxItems=ITEMS)
page=obj(dict(events=rows,high=SEQ,more=BOOL))
after=t('params.after')
high=t('blocks.high.outputs.result.seq')
leaf('messenger__realtime_discovery_read',dict(after=SEQ),page,[
    guard('session'),
    read('allocator','msg_account_sync_state','next_discovery_seq',IDENTITY,None),
    call('high','messenger__snapshot_discovery',row=t('blocks.allocator.outputs.data')),
    check('future',cmp('params.after','le','integer',high),SYNC),
    node('events','page',dict(datasource=DB,table='feishu_admin.msg_account_event',fields=list(event['properties']),
       conditions=[*IDENTITY,cond('discovery_seq',after,'GT'),cond('discovery_seq',high,'LE')],
       orderBy=[dict(fieldName='discovery_seq',direction='ASC')],page=1,pageSize=ITEMS),['datas','hasNextPage'])],
    dict(events=t('blocks.events.outputs.datas'),high=high,more=t('blocks.events.outputs.hasNextPage')),tx=ROOT_TX)

# A discovery notification is only a hint. Do not read a message or advance
# the device's offered/delivered watermark. A removal, revocation, missing
# epoch or obsolete projection forces a new snapshot without disclosing IDs.
hint=obj(dict(conversation_id=UUID,membership_version=ID,event_seq=ID))
conversation=t('params.item.conversation_public_id')
membership=t('params.item.membership_version')
access=call('context','messenger__sync_access',conversation_id=conversation)
leaf('messenger__realtime_discovery_item',dict(item=event,expected=ID),hint,[
    check('continuous',eq('params.item.discovery_seq',t('params.expected')),SYNC),
    check('joined',eq('params.item.kind','joined'),SYNC),
    {**access,'nextBlock':'epoch','errorNextBlock':'revoked'},
    {**check('revoked',False,SYNC),'nextBlock':None},
    check('epoch',eq('blocks.context.outputs.result.facts.actor.membership_version',membership),SYNC),
    clock(),check('live',cmp('params.item.expires_at','gt','datetime',NOW),SYNC),
    read('projection','msg_account_conversation','last_member_event_seq',
         [*IDENTITY,cond('conversation_public_id',conversation),cond('membership_version',membership),cond('state','joined')],None),
    exists('projection',SYNC)],dict(conversation_id=conversation,membership_version=membership,
          event_seq=t('blocks.projection.outputs.data.last_member_event_seq')),tx=ROOT_TX)

# Only the trusted WS adapter feeds a verified sequence to this internal leaf.
# Advance by the contiguous row count, never by a caller-selected watermark.
following=t('params.after',add(t('blocks.read.outputs.result.events.length','canonical_json')))
leaf('messenger__realtime_discovery_pull',dict(after=SEQ),
     obj(dict(after=SEQ,more=BOOL,hints=dict(type='array',items=hint,maxItems=ITEMS))),[
        call('read','messenger__realtime_discovery_read',after=after),
        branch('more',t('blocks.read.outputs.result.more'),'items','complete'),
        check('complete',eq('blocks.read.outputs.result.high',following),SYNC),
        loop('items','blocks.read.outputs.result.events','messenger__realtime_discovery_item',ITEMS,
             dict(item=t('iteration.item'),expected=t('params.after',add(t('iteration.index',p('integer_add',1),'canonical_json')))),'guard'),
        guard('guard')],
     dict(after=following,more=t('blocks.read.outputs.result.more'),hints=t('blocks.items.outputs.results')),tx=None)
