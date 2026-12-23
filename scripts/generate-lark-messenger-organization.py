"""Regenerate Messenger organization event handling, without publishing."""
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


def load(name):
    return json.loads((frags / ('messenger__' + name + '.json')).read_text())


uid='42dbcfa4-379f-5119-9cf1-5c3f3aa6d5e2'
name='organizationSync'
binding='messenger.organization.sync'
denied='SERVICE_FORBIDDEN'
request=obj(dict(event_id=dict(type='string',minLength=1,maxLength=160,pattern='\\S'),
    event_type=dict(enum=['member_joined','member_left','department_changed']),tenant_id=uuid,
    member_id=dict(type='string',minLength=1,maxLength=100),department_ids=dict(type='array',items=uuid,uniqueItems=True,maxItems=256),
    source_version=version))
mutation=obj(dict(id=uuid,version=version,replayed=boolean))
inputs=obj(dict(header=obj({'Idempotency-Key':key}),query=obj({}),body=request))
endpoint=dict(schemaVersion=2,module='messenger',uuid=uid,alias=name,method='POST',
  inputSchema=inputs,resultSchema=mutation,request=dict(header=['Idempotency-Key'],query=[],body=[dict(key=k) for k in request['properties']]),
  blocks=graph([call('command','organization_sync',dict(body=t('request.body'),key=t('request.header["Idempotency-Key"]')))]),
  response=b('command.result'))
save(assets/'apis/messenger_organization_sync.json',endpoint)
contract('organization-sync.request',inputs)
contract('organization-sync.response',mutation)

# The mTLS identity has a pinned tenant scope but never impersonates a user.
# Specialize the existing join/remove/CAS and discovery graphs with a tenant
# read from the verified Organization row. All transitions still share SQL.
def specialize(original, target):
    base=load(original)
    base=json.loads(json.dumps(base).replace('{{identity.tenantId}}','{{params.tenant_id}}'))
    base['uuid']='messenger__organization_'+target
    if 'tenant_id' not in base['params']:
        base['params'].append('tenant_id')
        base['inputSchema']['properties']['tenant_id']=ident
        base['inputSchema']['required'].append('tenant_id')
    return base


def publish(item):
    assert 'identity.' not in json.dumps(item)
    save(frags/(item['uuid']+'.json'),item)


def node(item,key):
    return next(n for n in item['blocks'] if n['uuid']==key)


tid=p('tenant_id')
mid=p('member_id')
cid=p('conversation_id')
for original,target in [('membership_join_source','join'),('membership_remove','remove')]:
    item=specialize(original,target)
    if target=='join':
        # A signed service reconciles the owner tenant's system groups only.
        item['blocks'].remove(node(item,'owner_actor'))
        node(item,'owner_tenant')['nextBlock']='current'
    node(item,'conversation')['inputs']['conditions']+=cond(dict(owner_tenant_id=tid,kind='group',status='active'))
    event=node(item,'event')['inputs']
    event['fragmentUuid']='messenger__organization_event'
    event['params']['tenant_id']=tid
    publish(item)
item=specialize('membership_event','event')
projection=node(item,'project')['inputs']
projection['fragmentUuid']='messenger__organization_projection'
projection['params']['tenant_id']=tid
publish(item)
publish(specialize('project_membership','projection'))

# System owner departure uses the established earliest-eligible-admin then
# earliest-eligible-member ordering. A department successor must still be in it.
for dept in (True,False):
    item=specialize('system_group_candidate','department_candidate' if dept else 'staff_candidate')
    eligibility=node(item,'eligible')['inputs']
    if dept:
        item['params'].append('department_id')
        item['inputSchema']['properties']['department_id']=ident
        item['inputSchema']['required'].append('department_id')
        eligibility['relations'].append(dict(type='inner',table='feishu_admin.member_department',alias='d',
                   localField='member_id',foreignField='member_id',fields=[]))
        eligibility['conditions']+=cond({'d.tenant_id':tid,'d.department_id':p('department_id')})
    publish(item)
    req=dict(tenant_id=ident,conversation_id=ident,from_member_id=ident)
    if dept:
        req.update(department_id=ident)
    params={k:p(k) for k in req}
    group='department' if dept else 'staff'
    fragment('organization_'+group+'_successor',obj(req),obj(dict(member_id=ident)),[
        call('admin','organization_'+group+'_candidate',dict(**params,role='admin')),
        branch('exists',b('admin.result.rows.length',cmp(0,'gt')),None,'member'),
        call('member','organization_'+group+'_candidate',dict(**params,role='member')),
        check('found',b('member.result.rows.length',cmp(0,'gt')),'OFFBOARDING_NO_GROUP_SUCCESSOR')
    ],responses=dict(exists_yes=dict(member_id=b('admin.result.rows[0].member_id')),
                     found=dict(member_id=b('member.result.rows[0].member_id'))))
item=specialize('offboarding_promote','promote')
item['inputSchema']['properties']['parties']=obj(dict(from_member_id=ident))
node(item,'event')['inputs']['params']['payload']['reason']='organization.sync'
publish(item)

# Scope owners provide only the current facts. Incoming operation names,
# department_ids and source_version never determine the granted memberships.
guard=[check('mtls',t('service.authentication',cmp('mtls')),denied),
       check('binding',t('service.binding',cmp(binding)),denied)]
fragment('messenger_organization_member',obj(dict(tenant_id=uuid,member_id=request['properties']['member_id'])),
         obj(dict(tenant_id=ident,member_id=ident,active=boolean)),[
    *guard,read('tenant','tenant','id',dict(public_id=tid,status='active'),'update'),exists('tenant',denied),
    read('person','member','id',dict(tenant_id=b('tenant.data.id'),public_id=mid),'update'),exists('person',denied),
    db('active','read','member','data',fields=['id'],conditions=[*cond(dict(id=b('person.data.id'),tenant_id=b('tenant.data.id'),
       account_status='active',deleted_at=None)),dict(group=False,fieldName='employment_status',conditionType='NEQ',fieldValue='departed')]),
],dict(tenant_id=b('tenant.data.id'),member_id=b('person.data.id'),active=b('active.data','not_null')),module='organization')
fragment('messenger_organization_account',obj(dict(tenant_id=ident,member_id=ident)),obj(dict(active=boolean)),[
    *guard,read('account','tenant_account','id',dict(tenant_id=tid,member_id=mid,status='active'),'share')
],dict(active=b('account.data','not_null')),module='auth')
fragment('messenger_organization_department',obj(dict(tenant_id=ident,member_id=ident,department_id=ident)),
         obj(dict(active=boolean)),[
    *guard,read('department','department','id',dict(id=p('department_id'),tenant_id=tid,deleted_at=None,status='active'),'share'),
    branch('active',b('department.data','not_null'),'link',None),
    read('link','member_department','id',dict(tenant_id=tid,member_id=mid,department_id=p('department_id')),'share')
],responses=dict(active_no=dict(active=False),link=dict(active=b('link.data','not_null'))),module='organization')

def assignment(group):
    params=dict(tenant_id=tid,conversation_id=cid,from_member_id=mid)
    if group=='department':
        params.update(department_id=b('conversation.data.department_id'))
    return [call(group+'_successor','organization_'+group+'_successor',params),
            call(group+'_remove','organization_remove',dict(conversation_id=cid,tenant_id=tid,
                participant_id=b('current.data.id'),reason='organization.sync')),
            call(group+'_promote','organization_promote',dict(tenant_id=tid,conversation_id=cid,
                member_id=b(group+'_successor.result.member_id'),parties=dict(from_member_id=mid)),nextBlock=None)]


fragment('organization_reconcile',obj(dict(conversation_id=ident,tenant_id=ident,member_id=ident,member_active=boolean,account_active=boolean)),
         obj(dict(changed=boolean)),[
    *guard,read('conversation','msg_conversation','id owner_member_id governance_kind department_id',
           dict(id=cid,owner_tenant_id=tid,status='active',kind='group'),'update'),exists('conversation',cas),
    read('current','msg_participant','id role',dict(conversation_id=cid,identity_tenant_id=tid,member_id=mid,state='joined'),'update'),
    branch('member',p('member_active'),'account','present'),
    branch('account',p('account_active'),'staff','present'),
    branch('staff',b('conversation.data.governance_kind',cmp('all_staff')),'join','department'),
    check('department',b('conversation.data.governance_kind',cmp('department')),denied),
    call('eligible','organization__messenger_organization_department',
         dict(tenant_id=tid,member_id=mid,department_id=b('conversation.data.department_id'))),
    branch('belongs',b('eligible.result.active'),'join','present'),
    call('join','organization_join',dict(tenant_id=tid,conversation_id=cid,member_id=mid,reason='organization.sync'),nextBlock=None),
    branch('present',b('current.data','not_null'),'owner',None),
    branch('owner',b('conversation.data.owner_member_id',cmp(mid)),'owner_role','regular'),
    check('regular',b('current.data.role',cmp('owner','ne')),cas),
    call('leave','organization_remove',dict(tenant_id=tid,conversation_id=cid,participant_id=b('current.data.id'),reason='organization.sync'),nextBlock=None),
    check('owner_role',b('current.data.role',cmp('owner')),cas),
    branch('transfer_staff',b('conversation.data.governance_kind',cmp('all_staff')),'staff_successor','department_successor'),
    *assignment('staff'),*assignment('department')
],responses=dict(join=dict(changed=b('join.result.changed')),present_no=dict(changed=False),
                 leave=dict(changed=b('leave.result.changed')),staff_promote=dict(changed=True),department_promote=dict(changed=True)))
actor_tenant=b('member.result.tenant_id')
actor_member=b('member.result.member_id')
hash_value=p('body','canonical_json',proc('digest','hex'))
event_key=b('event_key.result.hash')
notice_id=b('event.data.public_id')
source_version=p('body.source_version')
fragment('organization_key',obj(dict(key=key,tenant_id=ident,member_id=ident,request_hash=digest,event_id=uuid,version=version)),
         obj(dict(replayed=boolean)),[
    *guard,clock(),
    read('previous','msg_idempotency','id row_version expires_at request_hash result_json',
        dict(identity_tenant_id=tid,member_id=mid,operation_id=name,target_key=t('service.id'),idempotency_key=p('key')),'update'),
    branch('exists',b('previous.data','not_null'),'live','uuid'),
    branch('live',b('previous.data.expires_at',cmp(b('clock.data.at'),'gt','datetime')),'same','replace'),
    check('same',b('previous.data.request_hash',cmp(p('request_hash'))),conflict),
    check('event',b('previous.data.result_json.id',cmp(p('event_id'))),conflict,nextBlock=None),
    db('replace','update','msg_idempotency','affected',dict(id=b('previous.data.id'),identity_tenant_id=tid,
        member_id=mid,row_version=b('previous.data.row_version')),fields=dict(request_hash=p('request_hash'),
        result_json=dict(id=p('event_id'),version=p('version')),expires_at=b('clock.data.at',proc('datetime_normalize',86400)),
        row_version=b('previous.data.row_version',inc()),updated_at=b('clock.data.at'))),
    one('replace',nextBlock=None),random(),
    create('insert','msg_idempotency',dict(public_id=b('uuid.value'),identity_tenant_id=tid,member_id=mid,
        operation_id=name,target_key=t('service.id'),idempotency_key=p('key'),request_hash=p('request_hash'),state='completed',
        result_json=dict(id=p('event_id'),version=p('version')),expires_at=b('clock.data.at',proc('datetime_normalize',86400))))
],responses=dict(event=dict(replayed=True),replace_one=dict(replayed=False),insert=dict(replayed=False)))

# The tenant lock serializes duplicate claims. Source IDs remain deduplicated
# by the inbox after a request key expires, including after key rotation.
fragment('organization_sync',obj(dict(body=request,key=key)),mutation,[
    *guard,call('member','organization__messenger_organization_member',
          dict(tenant_id=p('body.tenant_id'),member_id=p('body.member_id'))),
    call('account','auth__messenger_organization_account',dict(tenant_id=actor_tenant,member_id=actor_member)),
    call('event_key','mutation_request_hash',dict(request=dict(tenant_id=p('body.tenant_id'),event_id=p('body.event_id')))),
    clock(),random(),
    db('claim','upsert','msg_inbox','uuid',idField='public_id',fields=dict(public_id=b('uuid.value'),provider=binding,
      event_key=event_key,payload_hash=hash_value,processed_at=b('clock.data.at')),conflictFields=['provider','event_key'],conflictAction='doNothing'),
    read('event','msg_inbox','public_id payload_hash',dict(provider=binding,event_key=event_key),'update'),exists('event',conflict),
    check('same',b('event.data.payload_hash',cmp(hash_value)),conflict),
    call('receipt','organization_key',dict(key=p('key'),tenant_id=actor_tenant,member_id=actor_member,request_hash=hash_value,
        event_id=notice_id,version=source_version)),
    branch('fresh',b('event.data.public_id',cmp(b('uuid.value'))),'groups',None),
    db('groups','list','msg_conversation','datas',fields=['id'],conditions=[
          *cond(dict(owner_tenant_id=actor_tenant,status='active',kind='group')),
          dict(group=False,fieldName='governance_kind',conditionType='IN',fieldValue=['all_staff','department'])],
          orderBy=[dict(fieldName='id',direction='ASC')],limit=5001),
    check('bounded',b('groups.datas.length',cmp(5000,'le')),cas),
    loop('reconcile',b('groups.datas'),'organization_reconcile',dict(conversation_id=t('iteration.item.id'),
          tenant_id=actor_tenant,member_id=actor_member,member_active=b('member.result.active'),
          account_active=b('account.result.active')),5000,'audit_id'),
    random('audit_id'),create('audit','msg_audit',dict(public_id=b('audit_id.value'),tenant_id=actor_tenant,
          action=name,request_id=t('traceId'),details=dict(resource_id=notice_id,service=t('service.id'),
          version=source_version,event_type=p('body.event_type'),groups_checked=b('groups.datas.length')),outcome='success'))
],responses=dict(fresh_no=dict(id=notice_id,version=source_version,replayed=True),
                 audit=dict(id=notice_id,version=source_version,replayed=False)),transaction={**tx,'retries':3})
