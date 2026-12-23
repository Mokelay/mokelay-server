"""Regenerate Calendar event commands, without publishing."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
assets = root / 'server/assets/lark'
frags = assets / 'apis/fragment'
schemas = assets / 'contracts/calendar'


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
missing = 'EVENT_UNAVAILABLE'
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
        fn = 'calendar__' + fn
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
                inputs=dict(items=items, fragmentUuid='calendar__'+fragment, params=params, maxItems=limit),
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


def fragment(name, inputs, outputs, nodes, response=None, responses=None, transaction=tx, module='calendar'):
    uid = module + '__' + name
    item = dict(schemaVersion=2, module=module, uuid=uid, fragment=True,
                params=[dict(key=k) if k=='original_key' or k not in inputs.get('required',[]) or isinstance(inputs['properties'][k].get('type'),list) else k for k in inputs['properties']], inputSchema=inputs, resultSchema=outputs,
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


import os,re
design=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
ops={x['operationId']:x for x in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if x['module']=='calendar'}
spec=json.loads((design/'calendar/tech-doc/api/openapi.json').read_text())['components']['schemas']
schemas.mkdir(parents=True,exist_ok=True)
for addition in [a for file in ['0041-calendar-visibility','0042-calendar-reminder-routing','0043-calendar-grants-audit'] for a in json.loads((design/('platform/db/mysql/migrations/'+file+'.json')).read_text())['additions']]:
    name=addition['name']
    tables=sorted(set(re.findall(r'\{\{base\}\}.`([a-z_]+)`',addition['sql'])))
    assert tables
    contract('db-'+name.replace('_','-'),{'type':'object','description':'Current member scoped Calendar routing facts, without event content.',
        'x-database-function':'feishu_admin.'+name,'x-read-tables':tables})


def dbfn(name,fn,fields,args,limit=1):
    return step(name,'callDbFunction',dict(datasource='Lark',functionName='feishu_admin.'+fn,
             fields=fields.split(),args=args,limit=limit,mode='read'),'data' if limit==1 else 'datas')


def scope(event):
    return dict(fragmentUuid='calendar__event_subject',params=dict(event_id=event))


def select(name,props):
    return {k:b(name+'.result.'+k) for k in props}


def policy(name,who):
    return step(name,'executeFragment',dict(fragmentUuid='calendar__event_policy',params={},
         readScope=dict(fragmentUuid='calendar__event_caller',params={}) if who=='actor' else scope(public)),'result')


def routine(name,props,src):
    return call(name,name,dict((k,src(k)) for k in props))


permitted='FORBIDDEN'
invalid='VALIDATION'
active='EVENT_CANCELLED'
owner=t('subject.tenantId')
public=p('event_id')
target=obj(dict(event_id=uuid))
target_input=dict(event_id=public)
any_object=dict(type='object')
nullable=dict(type=['object','null'])
subject=obj(dict(tenantId=ident,memberId=ident))
efields='id public_id tenant_id calendar_id organizer_tenant_id organizer_member_id title description_ast location meeting_url time_kind timezone start_at end_at start_date end_date state visibility availability attendee_edit attendee_invite attendee_list split_from_id schedule_version cancelled_at row_version'
ofields='id public_id tenant_id event_id original_key time_kind timezone start_at end_at start_date end_date state schedule_version snapshot_title materialized_at row_version'
fields='event_id public_id tenant_id tenant_public_id calendar_id calendar_public_id owner_member_id owner_public_id organizer_member_id organizer_public_id actor_owner actor_organizer actor_attendee grant_role internal_visibility archived'
facts=lambda name:dbfn(name,'read_calendar_event_facts',fields,[public])
fragment('event_subject',target,subject,[facts('route'),exists('route')],
    dict(tenantId=b('route.data.tenant_id'),memberId=b('route.data.organizer_member_id')))
fragment('event_caller',obj({}),subject,[],dict(tenantId=tenant,memberId=member))
fragment('event_policy',obj({}),obj(dict(allowed=boolean)),[
    call('contacts','contacts__files_collaboration_eligibility'),
    branch('external',b('contacts.result.allowed'),'policy',None),
    read('policy','cal_policy','external_allowed',dict(tenant_id=owner)),
    branch('known',b('policy.data','not_null'),'allowed',None),
    branch('allowed',b('policy.data.external_allowed'),None,None)
],responses=dict(external_no=dict(allowed=False),known_no=dict(allowed=True),allowed_no=dict(allowed=False),allowed_yes=dict(allowed=True)))
fragment('event_flags',target,obj(dict(row=nullable)),[
    read('row','cal_event','visibility attendee_edit attendee_invite attendee_list state',dict(tenant_id=owner,public_id=public))
],dict(row=b('row.data')))
rights='can_busy can_read can_edit can_cancel can_invite can_see_list organizer attendee'.split()
vis=obj(dict(**{k:boolean for k in rights},facts=nullable))
flag=lambda key:b('facts.data.'+key,cmp('1'))
allow=lambda **kw:dict(**{k:kw.get(k,False) for k in rights},facts=kw.get('facts'))
none=allow()
busy=allow(can_busy=True,facts=b('facts.data'))
readable={**busy,'can_read':True,'can_see_list':b('meta.result.row.attendee_list','boolean_value')}
invited={**readable,'can_edit':b('meta.result.row.attendee_edit','boolean_value'),'can_invite':b('meta.result.row.attendee_invite','boolean_value'),'attendee':True}
editor={**readable,'can_edit':True,'can_cancel':True,'can_invite':True,'can_see_list':True,
        'organizer':flag('actor_organizer'),'attendee':flag('actor_attendee')}
fragment('event_visibility',target,vis,[
    facts('facts'),branch('found',b('facts.data','not_null'),'live',None),
    branch('live',flag('archived'),None,'local'),
    branch('local',b('facts.data.tenant_id',cmp(tenant)),'meta','caller'),
    policy('caller','actor'),branch('allowed',b('caller.result.allowed'),'owner',None),
    policy('owner','owner'),branch('policy',b('owner.result.allowed'),'meta',None),
    step('meta','executeFragment',dict(fragmentUuid='calendar__event_flags',params=target_input,readScope=scope(public)),'result'),
    branch('available',b('meta.result.row','not_null'),'organizer',None),
    branch('organizer',flag('actor_organizer'),None,'own'),
    branch('own',flag('actor_owner'),None,'manager'),
    branch('manager',b('facts.data.grant_role',cmp('manager')),None,'editor'),
    branch('editor',b('facts.data.grant_role',cmp('editor')),None,'invited'),
    branch('invited',flag('actor_attendee'),None,'private'),
    branch('private',b('meta.result.row.visibility',cmp('private')),None,'reader'),
    branch('reader',b('facts.data.grant_role',cmp('reader')),None,'internal'),
    branch('internal',b('facts.data.tenant_id',cmp(tenant)),'default',None),
    branch('default',b('facts.data.internal_visibility',cmp('reader')),None,None)
],responses=dict(found_no=none,live_yes=none,allowed_no=none,policy_no=none,available_no=none,
    organizer_yes=editor,own_yes=editor,manager_yes=editor,editor_yes=editor,invited_yes=invited,private_yes=busy,
    reader_yes=readable,internal_no=busy,default_yes=readable,default_no=busy))

fragment('event_locked',target,obj(dict(event=any_object)),[
    read('plan','cal_event','calendar_id',dict(tenant_id=owner,public_id=public)),exists('plan'),
    read('calendar','cal_calendar','id',dict(tenant_id=owner,id=b('plan.data.calendar_id'),archived_at=None),'update'),exists('calendar'),
    read('event','cal_event',efields,dict(tenant_id=owner,calendar_id=b('calendar.data.id'),public_id=public),'update'),exists('event')
],dict(event=b('event.data')))
access_schema=obj(dict(tenant_id=ident,id=ident,row_version=ident,calendar_id=ident,event=any_object,
                       **{k:boolean for k in rights},facts=any_object))
fragment('event_access',target,access_schema,[
    call('session','session'),
    call('plan','event_visibility',target_input),check('permitted',b('plan.result.can_read')),
    call('row','event_locked',target_input,scope(public)),
    call('grant','event_visibility',target_input),check('fresh',b('grant.result.can_read')),
    check('proved',b('grant.result.facts.event_id',cmp(b('row.result.event.id'))))
],dict(**select('grant',rights+['facts']),event=b('row.result.event'),
       **{k:b('row.result.event.'+k) for k in ['tenant_id','id','row_version','calendar_id']}))
occ=p('occurrence_id')
fragment('occurrence_locked',obj(dict(occurrence_id=uuid,event_id=ident)),obj(dict(occurrence=any_object)),[
    read('row','cal_occurrence',ofields,dict(tenant_id=owner,public_id=occ,event_id=public),'update'),exists('row')
],dict(occurrence=b('row.data')))
occ_access=obj(dict(tenant_id=ident,id=ident,row_version=ident,event_access=access_schema,occurrence=any_object))
fragment('occurrence_access',obj(dict(occurrence_id=uuid)),occ_access,[
    dbfn('target','read_calendar_occurrence_target','event_public_id',[occ]),exists('target'),
    call('grant','event_access',dict(event_id=b('target.data.event_public_id'))),
    call('row','occurrence_locked',dict(occurrence_id=occ,event_id=b('grant.result.id')),scope(b('target.data.event_public_id')))
],dict(event_access=b('grant.result'),occurrence=b('row.result.occurrence'),
    **{k:b('row.result.occurrence.'+k) for k in ['tenant_id','id','row_version']}))


def optional(v=None):
    return proc('default_value',[v,'missing'])


def expand(value):
    if isinstance(value,list):
        return [expand(v) for v in value]
    if not isinstance(value,dict):
        return value
    if '$ref' in value:
        return definition(value['$ref'].split('/')[-1])
    return {k:expand(v) for k,v in value.items() if k not in ('example','description','default') or isinstance(v,dict)}


def definition(n):
    return expand(spec[n])


def array(item=any_object,maximum=200):
    return dict(type='array',items=item,maxItems=maximum)


def command(op,result,nodes,**options):
    asset=ops[op]
    leaf=''.join('_'+c.lower() if c.isupper() else c for c in op)
    original=next(v for methods in paths.values() for v in methods.values() if v.get('operationId')==op)
    reading=asset['target']['method']=='GET'
    service=op=='bookingRollForward'
    versioned=any(p.get('name')=='If-Match' for p in original['parameters'])
    body=definition(op+'Request')
    fields=body['properties']
    required=body.setdefault('required',[])
    for field in original['parameters']:
        if field.get('in') in ('path','query'):
            name=field['name']
            fields[name]=uuid if field['in']=='path' else expand(field['schema'])
            if field.get('required'):
                required.append(name)
    if op=='eventUpdate':
        body['minProperties']=2
    if 'title' in fields:
        fields['title']['minLength']=1
        fields['title']['pattern']=r'\S'
    h={} if reading or service else {'Idempotency-Key':key}
    if versioned:
        h['If-Match']=dict(type='string',pattern='^"[1-9][0-9]{0,15}"$')
    inputs=obj(dict(header=obj(h),query=body if reading else obj({}),body=obj({}) if reading else body))
    args=[dict(key=k,processors=['trim']) if k=='title' else
          dict(key=k,processors=[optional(50),as_number]) if k=='limit' else
          dict(key=k,processors=[optional(False),'boolean_value']) if k.startswith('include_') else
          k if k in required else dict(key=k) for k in fields]
    params=dict(body=t('request.query' if reading else 'request.body'))
    schema=dict(body=body)
    if not reading and not service:
        params.update(key=t('request.header["Idempotency-Key"]'))
        schema.update(key=key)
    if service:
        schema.update(actor=obj(dict(tenantId=ident,provider=dict(const='scheduler'))))
        params.update(actor=t('now',proc('env_value','larkCalendarServiceActor')))
        body['properties']['event_key'].update(minLength=1,pattern=r'^[^\x00-\x1f\x7f]+$')
    if versioned:
        params.update(if_match=t('request.header["If-Match"]'))
        schema.update(if_match=h['If-Match'])
    result=definition(result)
    endpoint=dict(schemaVersion=2,module='calendar',uuid=asset['reservedDslUuid'],alias=op,method=asset['target']['method'],
        inputSchema=inputs,resultSchema=result,request=dict(header=list(h),query=args if reading else [],body=[] if reading else args),
        blocks=graph([call('command',leaf,params)]),response=b('command.result'))
    fragment(leaf,obj(schema),result,nodes,transaction={**tx,'retries':3},**options)
    save(root/asset['targetAssetFile'],endpoint)
    contract(leaf.replace('_','-')+'.request',inputs)
    contract(leaf.replace('_','-')+'.response',result)


def merge(name,*items):
    return call(name,'event_merge',dict(items=list(items)))


def compare_on(name,field,operator,value):
    return dict(group=False,fieldName=field,fieldValue=value,conditionType=operator)


def listed(name,table,columns,where,limit,order='id',direction='ASC',extra=None):
    return db(name,'list',table,'datas',fields=columns.split(),conditions=cond(where)+(extra or []),limit=limit,
        orderBy=[dict(fieldName=order,direction=direction)])


def coalesce(name,source,field,output=None):
    return call(name,'event_'+field+'_field',dict(value=source))


paths=json.loads((design/'calendar/tech-doc/api/openapi.json').read_text())['paths']
fragment('event_merge',obj(dict(items=array())),any_object,[],p('items','object_merge'),transaction=None)
fragment('event_time_view',obj(dict(row=any_object)),obj(dict(time=definition('EventTime'))),[
    branch('timed',p('row.time_kind',cmp('timed')),None,None)
],responses=dict(timed_yes=dict(time=dict(kind='timed',timezone=p('row.timezone'),start_at=p('row.start_at'),end_at=p('row.end_at'))),
                 timed_no=dict(time=dict(kind='all_day',timezone=p('row.timezone'),start_date=p('row.start_date'),end_date=p('row.end_date')))),transaction=None)
for field,kind in [('meeting_url','string'),('room_id','string'),('until','string'),('count','integer'),('weekdays','array'),('month_day','integer'),('year_month','integer'),('nth_weekday','object')]:
    fragment('event_'+field+'_field',obj(dict(value=dict(type=[kind,'null']))),any_object,[
        branch('present',p('value','not_null'),None,None)
    ],responses=dict(present_yes=dict(fields={field:p('value')}),present_no=dict(fields={})),transaction=None)

rfields='id public_id tenant_id event_id frequency interval_value anchor_local timezone tzdb_version by_rule until_date occurrence_count duration_seconds all_day_span cutoff_key row_version'
fragment('event_recurrence_view',obj(dict(row=nullable)),any_object,[
    branch('recurring',p('row','not_null'),'until',None),
    coalesce('until',p('row.until_date'),'until'),coalesce('count',p('row.occurrence_count'),'count'),
    merge('rule',p('row.by_rule'),dict(frequency=p('row.frequency'),interval=p('row.interval_value')),
          b('until.result.fields'),b('count.result.fields'))
],responses=dict(recurring_no=dict(fields={}),rule=dict(fields=dict(recurrence=b('rule.result')))),transaction=None)

key_type=dict(type='string',maxLength=128)
fragment('event_instance',obj(dict(event=any_object,original_key=key_type)),obj(dict(row=any_object,patch=any_object)),[
    branch('instance',p('original_key',cmp('')),None,'occurrence'),
    read('occurrence','cal_occurrence',ofields,dict(tenant_id=owner,event_id=p('event.id'),original_key=p('original_key'))),
    exists('occurrence'),
    read('exception','cal_exception','patch',dict(tenant_id=owner,event_id=p('event.id'),original_key=p('original_key'))),
    branch('overridden',b('exception.data','not_null'),None,None)
],responses=dict(instance_yes=dict(row=p('event'),patch={}),
    overridden_yes=dict(row=b('occurrence.data'),patch=b('exception.data.patch')),overridden_no=dict(row=b('occurrence.data'),patch={})))
rsvp_args=dict(event_id=ident,occurrence=any_object,member_id=ident,tenant_id=ident,fallback=dict(type='string'))
rsvp_person=dict(tenant_id=owner,attendee_tenant_id=p('tenant_id'),attendee_member_id=p('member_id'))
fragment('event_response',obj(rsvp_args),obj(dict(response=dict(type='string'))),[
    branch('key',p('occurrence.original_key',optional(''),cmp('')),None,'specific'),
    read('specific','cal_rsvp','response',dict(**rsvp_person,occurrence_id=p('occurrence.id'),responding_schedule_version=p('occurrence.schedule_version'))),
    branch('override',b('specific.data','not_null'),None,'rules'),
    listed('rules','cal_response_rule','id response end_key',dict(**rsvp_person,event_id=p('event_id'),schedule_version=p('occurrence.schedule_version')),
        1,'start_key','DESC',[compare_on('start','start_key','LE',p('occurrence.original_key'))]),
    branch('found',b('rules.datas.length',cmp(1)),'end',None),
    branch('end',b('rules.datas[0].end_key','not_null'),'within',None),
    branch('within',p('occurrence.original_key',cmp(b('rules.datas[0].end_key'),'lt')),None,None)
],responses={**{k:dict(response=p('fallback')) for k in ['key_yes','found_no','within_no']},
    'override_yes':dict(response=b('specific.data.response')),
    **{k:dict(response=b('rules.datas[0].response')) for k in ['end_no','within_yes']}})
fragment('event_participant',obj(dict(person=any_object,event_id=ident,occurrence=any_object)),obj(dict(value=nullable)),[
    call('status','event_response',dict(member_id=p('person.member_id'),tenant_id=p('person.tenant_id'),fallback=p('person.response'),
            event_id=public,occurrence=p('occurrence'))),
    branch('departed',b('status.result.response',cmp('left')),None,None)
],responses=dict(departed_yes=dict(value=None),departed_no=dict(value=dict(
        identity=dict(tenant_id=p('person.tenant_public_id'),member_id=p('person.member_public_id')),
        participation=p('person.participation'),display_name=p('person.display_name'),
        external=p('person.tenant_id',cmp(owner,'ne')),response=b('status.result.response')))))
capabilities=lambda s:dict(can_read_details=s('can_read'),can_edit=s('can_edit'),can_invite=s('can_invite'),
     can_view_attendees=s('can_see_list'),can_cancel=s('can_cancel'),can_share=s('can_invite'),can_manage=False)
people_fields='attendee_id tenant_id tenant_public_id member_id member_public_id display_name account_status participation response left_at row_version'
event=lambda k,*args:p('access.event.'+k,*args)
fragment('event_projection',obj(dict(access=access_schema,original_key=key_type,people=array())),definition('Event'),[
    check('owner',event('tenant_id',cmp(owner))),
    read('recurrence','cal_recurrence',rfields,dict(tenant_id=owner,event_id=event('id'))),
    call('rule','event_recurrence_view',dict(row=b('recurrence.data'))),
    coalesce('meeting',event('meeting_url'),'meeting_url'),
    call('instance','event_instance',dict(event=p('access.event'),original_key=p('original_key'))),
    call('time','event_time_view',dict(row=b('instance.result.row'))),
    loop('people',p('people'),'event_participant',dict(person=t('iteration.item'),event_id=event('id'),occurrence=b('instance.result.row')),200,'result'),
    merge('result',dict(id=event('public_id'),calendar_id=p('access.facts.calendar_public_id'),
        organizer=dict(tenant_id=p('access.facts.tenant_public_id'),member_id=p('access.facts.organizer_public_id')),
        title=b('instance.result.patch.title',optional(event('title'))),description=b('instance.result.patch.description',optional(event('description_ast'))),location=b('instance.result.patch.location',optional(event('location'))),time=b('time.result.time'),
        state=b('instance.result.row.state'),visibility=event('visibility'),availability=event('availability'),
        attendee_edit=event('attendee_edit','boolean_value'),attendee_invite=event('attendee_invite','boolean_value'),
        attendee_list=event('attendee_list','boolean_value'),version=event('row_version',as_number),schedule_version=event('schedule_version',as_number),
        attendees=b('people.results',proc('array_map','/value'),proc('array_filter',dict(type='object'))),
        capabilities=capabilities(lambda k:p('access.'+k))),b('rule.result.fields'),b('meeting.result.fields'))
],b('result.result'))

def event_read(data):
    return call('detail','event_get',dict(body=dict(event_id=data)))


body_event=p('body.event_id')
command('eventGet','Event',[
    call('viewer','event_access',dict(event_id=body_event)),
    dbfn('members','read_calendar_attendee_facts',people_fields,[body_event],1000),
    call('projection','event_projection',dict(access=b('viewer.result'),original_key=p('body.original_key',optional('')),
        people=b('members.datas',proc('array_filter',dict(properties=dict(left_at=dict(type='null'),account_status=dict(const='active')))))),
        scope(body_event))
],response=b('projection.result'))


def hashed(path='params'):
    return t(path,'canonical_json',proc('digest','hex'))


def begin(operation,resource,source=tenant):
    return call('receipt','request_begin',dict(tenant_id=source,operation=operation,target_key=resource,
       key=p('key'),request_hash=hashed()))


def finish(result):
    return call('finish','request_finish',dict(id=b('receipt.result.id'),request_hash=hashed(),result=result))


def locked():
    return [call('guard','organization__lock_tenant_exclusive',dict(tenant_id=tenant)),call('session','session')]


def recorded(operation,event_id,calendar_id,public_id,version_number,details=None,subject=False):
    return call('record','record_subject_change' if subject else 'record_change',dict(event_id=event_id,calendar_id=calendar_id,id=public_id,
            action=operation,changes=details or dict(version=version_number),version=version_number))


def patch(name,table,where,fields):
    return db(name,'update',table,'affected',where,fields=fields)


def bump(row='row.data',name='clock'):
    return dict(updated_at=b(name+'.data.at'),row_version=b(row+'.row_version',inc()))


def expected(k='access'):
    return check('version',p('if_match',cmp(dict(template='"{{blocks.'+k+'.outputs.result.row_version}}"'))),cas)


def replay(first,then):
    return branch('prior',b('receipt.result.replayed'),first,then)


ref=b('receipt.result.result.id')
uid=b('uuid.value')
now=b('clock.data.at')
saved=obj(dict(saved=boolean))
done=dict(saved=True)
present=lambda k:p(k,optional(),'not_null')
absent=lambda k:p(k,optional(),'not_null',cmp(False))
body=lambda k,*ops:p('body.'+k,*ops)
time=lambda k,*ops:p('time.'+k,*ops)
time_err='INVALID_TIME'
rule_err='INVALID_RECURRENCE'
content='CONTENT_INVALID'
outside='OWNER_TENANT_MISMATCH'
string=dict(type='string')
aslocal=lambda zone:proc('datetime_normalize',dict(format='local_datetime',timeZone=zone))
asdate=lambda zone:proc('datetime_normalize',dict(format='local_date',timeZone=zone))
prefix=lambda n:proc('string_slice',[0,n])
midnight=lambda name,*ops:dict(template='{{params.'+name+'}}T00:00:00Z',processors=list(ops))
fragment('event_content',obj(dict(body=any_object)),saved,[
    check('title',body('title','trim',cmp('','ne')),content),
    check('length',body('description',optional([]),proc('array_map','/text'),proc('array_join',dict(separator='',maxItemCodepoints=10000)),proc('max',10000),'not_null'),content),
    branch('meeting',present('body.meeting_url'),'link',None),
    check('link',body('meeting_url',proc('regex',[r'^https://[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?(?:[/?#][^\s\\]*)?$','test'])),content)
],done,transaction=None)
time_model=obj(dict(anchor=key_type,duration=dict(type=['null','integer']),span=dict(type=['null','integer'])))
fragment('event_local',obj(dict(local=key_type)),obj(dict(anchor=key_type)),[
    branch('minute',p('local',proc('string_slice',[16,29]),cmp(':00.000000000')),None,'seconds'),
    branch('seconds',p('local',proc('string_slice',[19,29]),cmp('.000000000')),None,None)
],responses=dict(minute_yes=dict(anchor=p('local',prefix(16))),seconds_yes=dict(anchor=p('local',prefix(19))),
                  seconds_no=dict(anchor=p('local',prefix(26)))),transaction=None)
fragment('event_validate_time',obj(dict(time=definition('EventTime'))),time_model,[
    check('zone',time('timezone','timezone_check',cmp('','ne')),time_err),
    branch('timed',time('kind',cmp('timed')),'range','day'),
    check('range',time('end_at',cmp(time('start_at'),'gt','datetime')),time_err),
    call('local','event_local',dict(local=time('start_at',aslocal(time('timezone')))),nextBlock=None),
    check('day',time('end_date',cmp(time('start_date'),'gt')),time_err)
],responses=dict(local=dict(anchor=b('local.result.anchor'),
        duration=time('end_at',proc('datetime_diff',{'from':time('start_at')})),span=None),
    day=dict(anchor=time('start_date'),span=midnight('time.end_date',proc('datetime_diff',{'from':midnight('time.start_date'),'unit':'days'})),duration=None)),transaction=None)

rule=lambda k,*args:p('rule.'+k,*args)
rule_shape=dict(rule=definition('Recurrence'),time=definition('EventTime'),clock=time_model)
fragment('event_by_rule',obj(dict(items=array())),obj(dict(fields=any_object)),[],dict(fields=p('items','object_merge')),transaction=None)
fragment('event_validate_rule',obj(rule_shape),obj(dict(row=any_object)),[
    branch('until',present('rule.until'),'finite','week'),
    check('finite',absent('rule.count'),rule_err),
    branch('week',rule('frequency',cmp('weekly')),'weekdays','month'),
    check('weekdays',present('rule.weekdays'),rule_err,nextBlock='done'),
    branch('month',rule('frequency',cmp('monthly')),'nth','year'),
    branch('nth',present('rule.nth_weekday'),'only_nth','monthly'),
    check('only_nth',absent('rule.month_day'),rule_err,nextBlock='done'),
    check('monthly',present('rule.month_day'),rule_err,nextBlock='done'),
    branch('year',rule('frequency',cmp('yearly')),'year_month','done'),
    check('year_month',present('rule.year_month'),rule_err),
    check('year_day',present('rule.month_day'),rule_err),
    check('done',rule('interval',cmp(1,'ge')),rule_err),
    *[call('pick_'+k,'event_'+k+'_field',dict(value=rule(k,optional()))) for k in ['weekdays','month_day','year_month','nth_weekday']],
    call('by','event_by_rule',dict(items=[b('pick_'+k+'.result.fields') for k in ['weekdays','month_day','year_month','nth_weekday']]))
],dict(row=dict(anchor_local=p('clock.anchor'),timezone=time('timezone'),tzdb_version=p('clock.anchor',proc('env_value','runtimeTzdbVersion')),
      frequency=rule('frequency'),interval_value=rule('interval'),by_rule=b('by.result.fields'),until_date=rule('until',optional()),
      occurrence_count=rule('count',optional()),duration_seconds=p('clock.duration'),all_day_span=p('clock.span'))),transaction=None)

def generate(limit=94,**opts):
    return proc('recurrence_expand',dict(invalidDay='skip',limit=limit,maxPeriods=2000,**opts))


schedule_schema=obj(dict(items=array(),rule=nullable))
fragment('event_schedule',obj(dict(time=definition('EventTime'),rule=nullable)),schedule_schema,[
    call('when','event_validate_time',dict(time=p('time'))),
    branch('repeat',p('rule','not_null'),'valid','single'),
    call('valid','event_validate_rule',dict(rule=p('rule'),time=p('time'),clock=b('when.result'))),
    call('definition','recurrence_definition',dict(event=dict(time_kind=time('kind')),recurrence=b('valid.result.row'))),
    call('expand','event_series',dict(page=b('definition.result.definition',generate())),nextBlock=None),
    branch('single',time('kind',cmp('timed')),None,None)
],responses=dict(expand=dict(items=b('expand.result.items'),rule=b('valid.result.row')),
    single_yes=dict(items=[dict(local=b('when.result.anchor'),instant=time('start_at'),endInstant=time('end_at'))],rule=None),
    single_no=dict(items=[dict(local=b('when.result.anchor'),date=time('start_date'),endDate=time('end_date'))],rule=None)),transaction=None)


fragment('event_series',obj(dict(page=any_object)),obj(dict(items=array())),[
    check('nonempty',p('page.items.length',cmp(0,'gt')),rule_err)
],dict(items=p('page.items')),transaction=None)
fragment('event_rule_store',obj(dict(event_id=ident,rule=nullable)),saved,[
    branch('repeat',p('rule','not_null'),'uuid',None),
    random(),create('create','cal_recurrence',dict(public_id=uid,tenant_id=tenant,event_id=public,
           **{k:rule(k) for k in 'anchor_local timezone tzdb_version frequency interval_value by_rule until_date occurrence_count duration_seconds all_day_span'.split()}))
],done)
i=t('iteration.item')
item=lambda k,*args:t('iteration.item.'+k,*args)
moment=lambda k,*args:p('moment.'+k,*args)
moment_fields=dict(time_kind=p('event.time_kind'),timezone=p('event.timezone'),start_at=moment('instant',optional()),
                   end_at=moment('endInstant',optional()),start_date=None,end_date=None)
day_fields=dict(time_kind=p('event.time_kind'),timezone=p('event.timezone'),start_date=moment('date'),end_date=moment('endDate'),start_at=None,end_at=None)
occ_default=dict(tenant_id=p('event.tenant_id'),event_id=p('event.id'),original_key=moment('local'))
def make_occurrence(name,fields):
    return create(name,'cal_occurrence',dict(**occ_default,public_id=uid,materialized_at=p('at'),schedule_version=p('event.schedule_version'),
        snapshot_title=p('event.title'),**fields))


fragment('event_materialize',obj(dict(moment=any_object,event=any_object,at=string)),obj(dict(occurrence=any_object)),[
    random(),branch('timed',p('event.time_kind',cmp('timed')),'time','day'),
    dict(make_occurrence('time',moment_fields),nextBlock='created'),make_occurrence('day',day_fields),
    read('created','cal_occurrence',ofields,occ_default),exists('created')
],dict(occurrence=b('created.data')))
fragment('event_invitation',obj(dict(actor=any_object,event=any_object)),obj(dict(added=boolean)),[
    call('target','participant',dict(identity=p('actor.identity'))),
    call('invite','invite',dict(tenant_id=p('event.tenant_id'),event_id=p('event.id'),calendar_id=p('event.calendar_id'),
         organizer_member_id=p('event.organizer_member_id'),attendee_tenant_id=b('target.result.tenant_id'),
         attendee_member_id=b('target.result.member_id'),participation=p('actor.participation')))
],b('invite.result'))
invite=dict(tenant_id=tenant,event_id=b('row.data.id'),attendee_tenant_id=tenant,attendee_member_id=member,
    public_id=b('person.value'),response='accepted',responded_at=now,participation='required')


def event_values(src):
    return dict(time_kind=src('time.kind'),timezone=src('time.timezone'),
        start_at=src('time.start_at',optional()),end_at=src('time.end_at',optional()),
        start_date=src('time.start_date',optional()),end_date=src('time.end_date',optional()),title=src('title','trim'),
        description_ast=src('description',optional([])),location=src('location',optional('')),meeting_url=src('meeting_url',optional()),
        visibility=src('visibility',optional('default')),availability=src('availability',optional('busy')),
        attendee_list=src('attendee_list',optional(True)),attendee_edit=src('attendee_edit',optional(False)),attendee_invite=src('attendee_invite',optional(True)))


create_body=definition('eventCreateRequest')
fragment('event_insert',obj(dict(body=create_body,calendar_id=ident)),definition('EventSave'),[
    call('content','event_content',dict(body=p('body'))),
    call('schedule','event_schedule',dict(time=body('time'),rule=body('recurrence',optional()))),
    call('conflicts','event_conflicts',dict(body=p('body'))),
    clock(),random(),create('insert','cal_event',dict(tenant_id=tenant,public_id=uid,calendar_id=p('calendar_id'),
       organizer_tenant_id=tenant,organizer_member_id=member,**event_values(body))),
    read('row','cal_event',efields,dict(tenant_id=tenant,public_id=uid)),exists('row'),
    random('person'),create('organizer','cal_attendee',invite),
    call('rule','event_rule_store',dict(event_id=b('row.data.id'),rule=b('schedule.result.rule'))),
    loop('invite',body('attendees',optional([])),'event_invitation',dict(actor=i,event=b('row.data')),199,'materialize'),
    loop('materialize',b('schedule.result.items'),'event_materialize',dict(moment=i,event=b('row.data'),at=now),94,'booking'),
    call('booking','event_room_intent',dict(room_id=body('room_id',optional()),event=b('row.data'),
        occurrences=b('materialize.results',proc('array_map','/occurrence')),at=now)),
    call('reminders','event_default_reminders',dict(occurrences=b('materialize.results',proc('array_map','/occurrence')),event_id=uid,at=now)),
    recorded('eventCreate',b('row.data.id'),p('calendar_id'),uid,1),event_read(uid)
],dict(event=b('detail.result'),bookings=b('booking.result.items')))
fragment('event_replay',target,definition('EventSave'),[
    event_read(public),call('current','booking_window_get',dict(body=dict(event_id=public)))
],dict(event=b('detail.result'),bookings=b('current.result.items')))
command('eventCreate','EventSave',[
    *locked(),call('access','access',dict(calendar_id=body('calendar_id'))),
    check('authorized',b('access.result.can_edit'),permitted),
    check('local',b('access.result.tenant_id',cmp(tenant)),outside),
    begin('eventCreate',body('calendar_id')),replay('replay','insert'),
    call('replay','event_replay',dict(event_id=ref),nextBlock=None),
    call('insert','event_insert',dict(body=p('body'),calendar_id=b('access.result.id'))),
    finish(dict(id=b('insert.result.event.id'),version=b('insert.result.event.version')))
],responses=dict(replay=b('replay.result'),finish=b('insert.result')))

# Room eligibility and overlapping occupancy are serialized on the room row.
booking_schema=definition('Booking')
bookings=obj(dict(items=array(booking_schema)))
booking_fields='id public_id tenant_id room_id occurrence_id start_at end_at state schedule_version failure_code attempt_key decided_at row_version'
room_fields='id public_id tenant_id timezone enabled approval_required horizon_days'
invalid_room='ROOM_UNAVAILABLE'
def day_end(name,offset):
    return midnight(name,proc('datetime_normalize',offset*86400),prefix(10))


fragment('booking_horizon',obj(dict(day=dict(type='string',format='date'))),obj(dict(until=string)),[],
    dict(until=day_end('day',90)),transaction=None)
occrow=lambda k,*ops:p('occurrence.'+k,*ops)
room=lambda k,*ops:p('room.'+k,*ops)
def booking_view(row,room_id,occ_id):
    return dict(id=b(row+'.data.public_id'),room_id=room_id,occurrence_id=occ_id,state=b(row+'.data.state'),
                reason=b(row+'.data.failure_code',proc('default_value','')),schedule_version=b(row+'.data.schedule_version',as_number),
                version=b(row+'.data.row_version',as_number))


def booking_row(name,tenant_id,room_id,occ_id):
    return read(name,'cal_booking',booking_fields,dict(tenant_id=tenant_id,room_id=room_id,occurrence_id=occ_id),'update')


booking_params=dict(event=any_object,occurrence=any_object,room=any_object,at=string,key=key)
booking_state=obj(dict(state=string,reason=string))
booking_where=dict(tenant_id=room('tenant_id'),room_id=room('id'),occurrence_id=occrow('id'))
offer=lambda key:dict(state=key,reason='')
fragment('booking_status',obj(booking_params),booking_state,[
    call('eligible','booking_room_access',dict(room_id=room('public_id'),start_at=occrow('start_at'),end_at=occrow('end_at'),
        actor_member_id=p('event.organizer_member_id'))),
    branch('allowed',b('eligible.result.allowed'),'approval',None),
    branch('approval',room('approval_required','boolean_value'),None,'previous'),
    read('previous','cal_room_day_lock','id',dict(tenant_id=room('tenant_id'),room_id=room('id'),
        local_date=occrow('start_at',asdate(room('timezone')))),'update'),
    branch('exists',b('previous.data','not_null'),'overlap','uuid'),
    random(),create('day','cal_room_day_lock',dict(tenant_id=room('tenant_id'),room_id=room('id'),
        local_date=occrow('start_at',asdate(room('timezone'))),public_id=uid)),
    listed('overlap','cal_booking','id',dict(tenant_id=room('tenant_id'),room_id=room('id'),state='confirmed'),1,
        extra=[compare_on('start','start_at','LT',occrow('end_at')),compare_on('end','end_at','GT',occrow('start_at')),
               compare_on('self','occurrence_id','NEQ',occrow('id'))]),
    branch('available',b('overlap.datas.length',cmp(0)),None,None)
],responses=dict(allowed_no=dict(state='conflict',reason='ROOM_UNAVAILABLE'),approval_yes=offer('pending_approval'),
    available_yes=offer('confirmed'),available_no=dict(state='conflict',reason='ROOM_CONFLICT')))


def notice(name,kind,event,recipient,tenant_id,occ_id=None):
    return [random(name+'_id'),create(name,'cal_notification',dict(tenant_id=tenant_id,event_id=event,
        occurrence_id=occ_id,recipient_tenant_id=tenant_id,recipient_member_id=recipient,kind=kind,
        public_id=b(name+'_id.value'),event_key=b(name+'_id.value')))]


def not_reserved(room,occurrence):
    return dict(id=occurrence('public_id'),room_id=room('public_id'),occurrence_id=occurrence('public_id'),
        state='not_reserved',schedule_version=occurrence('schedule_version',as_number),version=occurrence('row_version',as_number),reason='OUTSIDE_WINDOW')


def result_cast(name):
    return booking_view(name,room('public_id'),occrow('public_id'))


def booking_mutations():
    values=dict(start_at=occrow('start_at'),end_at=occrow('end_at'),state=b('status.result.state'),
        schedule_version=occrow('schedule_version'),failure_code=b('status.result.reason'),
        attempt_key=p('key'),decided_at=p('at'))
    return [call('status','booking_status',{k:p(k)for k in booking_params}),
      branch('update',b('prior.data','not_null'),'write','uuid'),
      patch('write','cal_booking',dict(id=b('prior.data.id'),tenant_id=room('tenant_id'),row_version=b('prior.data.row_version')),
         dict(**values,row_version=b('prior.data.row_version',inc()),updated_at=p('at'),
               approval_actor_member_id=None,approval_actor_tenant_id=None,approval_decided_at=None)),
      one('write',nextBlock='recorded'),
      random(),create('insert','cal_booking',dict(**booking_where,**values,public_id=uid)),
      read('recorded','cal_booking',booking_fields,booking_where),exists('recorded'),
      branch('had',b('prior.data','not_null'),'changed','notify_id'),
      branch('changed',b('prior.data.state',cmp(b('recorded.data.state'))),None,'notify_id'),
      *notice('notify','booking',p('event.id'),p('event.organizer_member_id'),room('tenant_id'),occrow('id'))]


fragment('booking_reserve',obj(booking_params),booking_schema,[
    check('timed',occrow('time_kind',cmp('timed')),time_err),
    check('owner',occrow('tenant_id',cmp(room('tenant_id'))),outside),
    call('horizon','booking_horizon',dict(day=p('at',asdate(room('timezone'))))),
    branch('within',occrow('start_at',asdate(room('timezone')),cmp(b('horizon.result.until'),'lt')),'prior',None),
    read('prior','cal_booking',booking_fields,booking_where,'update'),
    branch('exists',b('prior.data','not_null'),'version','status'),
    branch('version',b('prior.data.schedule_version',cmp(occrow('schedule_version'))),'confirmed','status'),
    branch('confirmed',b('prior.data.state',cmp('confirmed')),None,'pending'),
    branch('pending',b('prior.data.state',cmp('pending_approval')),None,'status'),
    *booking_mutations()
],responses=dict(within_no=not_reserved(room,occrow),confirmed_yes=result_cast('prior'),pending_yes=result_cast('prior'),
                  changed_yes=result_cast('recorded'),notify=result_cast('recorded')))

fragment('event_room_intent',obj(dict(room_id=dict(type=['string','null']),event=any_object,occurrences=array(),at=string)),bookings,[
    branch('room',p('room_id','not_null'),'timed',None),
    check('timed',p('event.time_kind',cmp('timed')),time_err),
    call('eligible','room_eligibility',dict(room_id=p('room_id'))),
    check('allowed',b('eligible.result.allowed'),invalid_room),
    random(),create('intent','cal_room_request',dict(public_id=uid,tenant_id=tenant,event_id=p('event.id'),room_id=b('eligible.result.room.id'))),
    call('tomorrow','booking_tomorrow',dict(room=b('eligible.result.room'),today=p('at',asdate(b('eligible.result.room.timezone'))))),
    loop('reserve',p('occurrences'),'booking_reserve',dict(room=b('eligible.result.room'),occurrence=i,event=p('event'),at=p('at'),key=uid),94,None)
],responses=dict(room_no=dict(items=[]),reserve_done=dict(items=b('reserve.results'))))

def projection_room(name,occurrence):
    return listed(name,'cal_booking',booking_fields,dict(tenant_id=owner,occurrence_id=occurrence),1,'decided_at','DESC')


fragment('booking_item',obj(dict(occurrence=any_object,room=nullable)),obj(dict(value=nullable)),[
    listed('latest','cal_booking',booking_fields,dict(tenant_id=owner,occurrence_id=occrow('id')),1,'decided_at','DESC'),
    branch('booking',b('latest.datas.length',cmp(1)),'row','known'),
    read('row','cal_booking',booking_fields,dict(tenant_id=owner,id=b('latest.datas[0].id'))),exists('row'),
    read('room','cal_room','id public_id',dict(tenant_id=owner,id=b('row.data.room_id'))),
    dict(exists('room'),nextBlock=None),branch('known',p('room','not_null'),None,None)
],responses=dict(room_present=dict(value=booking_view('row',b('room.data.public_id'),occrow('public_id'))),
                 known_yes=dict(value=not_reserved(room,occrow)),known_no=dict(value=None)))
fragment('booking_window',obj(dict(event=any_object,at=string)),definition('BookingWindow'),[
    read('request','cal_room_request','id room_id',dict(tenant_id=owner,event_id=p('event.id'),stopped_at=None)),
    branch('intended',b('request.data','not_null'),'room','none'),
    read('room','cal_room',room_fields,dict(tenant_id=owner,id=b('request.data.room_id'))),exists('room'),
    call('planned','booking_view',dict(event=p('event'),room=b('room.data'),timezone=b('room.data.timezone'),at=p('at')),nextBlock=None),
    call('none','booking_view',dict(event=p('event'),room=None,timezone=p('event.timezone'),at=p('at')))
],responses=dict(planned=b('planned.result'),none=b('none.result')))
fragment('booking_view',obj(dict(event=any_object,room=nullable,timezone=string,at=string)),definition('BookingWindow'),[
    call('end','booking_horizon',dict(day=p('at',asdate(p('timezone'))))),
    listed('items','cal_occurrence',ofields,dict(tenant_id=owner,event_id=p('event.id')),200,'original_key'),
    loop('bookings',b('items.datas'),'booking_item',dict(occurrence=i,room=p('room')),200,None)
],dict(event_id=p('event.public_id'),reserved_until=b('end.result.until'),future_status='not_reserved',items=b('bookings.results',proc('array_map','/value'),proc('array_filter',dict(type='object')))))
command('bookingWindowGet','BookingWindow',[
    call('access','event_access',dict(event_id=body_event)),clock(),
    call('window','booking_window',dict(event=b('access.result.event'),at=now),scope(body_event))
],response=b('window.result'))


def room_lock(name,room_id):
    return read(name,'cal_room',room_fields,dict(tenant_id=tenant,id=room_id),'update')


def active_booking(name,occ,extra=None):
    return listed(name,'cal_booking',booking_fields,dict(tenant_id=tenant,occurrence_id=occ),1,'decided_at','DESC',
       [compare_on('state','state','IN',['pending_approval','confirmed','conflict','rejected'])]+(extra or []))


def release_current(name,row,state='released'):
    return patch(name,'cal_booking',dict(tenant_id=tenant,id=b(row+'.id'),row_version=b(row+'.row_version')),
         dict(state=state,decided_at=now,row_version=b(row+'.row_version',inc()),updated_at=now))


fragment('booking_lock_rooms',obj(dict(room_id=ident,previous=nullable)),saved,[
    branch('prior',p('previous','not_null'),'first','target'),
    branch('first',p('previous.room_id',cmp(p('room_id'),'lt','integer')),'original','new'),
    room_lock('original',p('previous.room_id')),dict(room_lock('target',p('room_id')),nextBlock=None),
    room_lock('new',p('room_id')),room_lock('old',p('previous.room_id'))
],done)
fragment('booking_change_room',obj(dict(room_id=ident,previous=array(maximum=1))),saved,[
    branch('exists',p('previous.length',cmp(1)),'both','single'),
    call('single','booking_lock_rooms',dict(room_id=p('room_id'),previous=None),nextBlock=None),
    call('both','booking_lock_rooms',dict(room_id=p('room_id'),previous=p('previous[0]'))),
    branch('same',p('room_id',cmp(p('previous[0].room_id'))),None,'clock'),
    clock(),read('old','cal_booking',booking_fields,dict(tenant_id=tenant,id=p('previous[0].id'),row_version=p('previous[0].row_version')),'update'),
    exists('old',cas),release_current('release','old.data'),one('release')
],done)
booking_lookup_input=obj(dict(id=uuid,occurrence=any_object))
fragment('booking_lookup',booking_lookup_input,booking_schema,[
    read('row','cal_booking',booking_fields,dict(tenant_id=tenant,public_id=p('id'),occurrence_id=occrow('id'))),
    exists('row'),read('room','cal_room',room_fields,dict(tenant_id=tenant,id=b('row.data.room_id'))),exists('room',invalid_room)
],booking_view('row',b('room.data.public_id'),occrow('public_id')))
fragment('booking_replay',obj(dict(id=uuid,occurrence=any_object,room_id=uuid)),booking_schema,[
    branch('future',p('id',cmp(occrow('public_id'))),'room','record'),
    call('record','booking_lookup',dict(id=p('id'),occurrence=p('occurrence')),nextBlock=None),
    read('room','cal_room',room_fields,dict(tenant_id=tenant,public_id=p('room_id'))),exists('room',invalid_room)
],responses=dict(record=select('record',booking_schema['properties']),room_present=not_reserved(lambda k,*ops:b('room.data.'+k,*ops),occrow)))
ac=lambda k,*ops:b('access.result.'+k,*ops)
selected=ac('occurrence')
ev=ac('event_access.event')
def booking_guard(action):
    return [
        call('access','occurrence_access',dict(occurrence_id=body('occurrence_id'))),
        check('local',ac('tenant_id',cmp(tenant)),invalid_room),
        check('edit',ac('event_access.can_edit'),permitted),
        check('active',ac('event_access.event.state',cmp('active')),active),
        check('live',ac('occurrence.state',cmp('active')),active),
        begin(action,body('occurrence_id')),replay('replay','version'),
        call('replay','booking_replay' if action=='bookingAttempt' else 'booking_lookup',
          dict(id=ref,occurrence=selected,**(dict(room_id=body('room_id')) if action=='bookingAttempt' else {})),nextBlock=None),
        expected(),clock()]


def audit_booking(name):
    return [recorded(name,ac('event_access.id'),ac('event_access.calendar_id'),b('result.result.id'),
                     b('result.result.version'),dict(state=b('result.result.state'))),
           finish(dict(id=b('result.result.id'),version=b('result.result.version')))]


booking_result=dict(replay=b('replay.result'),finish=b('result.result'))
command('bookingAttempt','Booking',[
    *booking_guard('bookingAttempt'),
    read('requested','cal_room','id',dict(tenant_id=tenant,public_id=body('room_id'))),exists('requested',invalid_room),
    active_booking('previous',ac('id')),
    call('locks','booking_change_room',dict(room_id=b('requested.data.id'),previous=b('previous.datas'))),
    call('room','room_eligibility',dict(room_id=body('room_id'))),
    check('allowed',b('room.result.allowed'),invalid_room),
    call('result','booking_reserve',dict(room=b('room.result.room'),occurrence=selected,event=ev,at=now,key=p('key'))),
    *audit_booking('bookingAttempt')
],responses=booking_result)
command('bookingRelease','Booking',[
    *booking_guard('bookingRelease'),
    listed('latest','cal_booking',booking_fields,dict(tenant_id=tenant,occurrence_id=ac('id')),1,'decided_at','DESC'),
    check('prior_row',b('latest.datas.length',cmp(1)),invalid_room),room_lock('room',b('latest.datas[0].room_id')),exists('room',invalid_room),
    read('row','cal_booking',booking_fields,dict(tenant_id=tenant,id=b('latest.datas[0].id')),'update'),exists('row',cas),
    branch('released',b('row.data.state',cmp('released')),'result','release'),
    release_current('release','row.data'),one('release'),
    call('result','booking_lookup',dict(id=b('row.data.public_id'),occurrence=selected)),*audit_booking('bookingRelease')
],responses=booking_result)


# Event edits keep ownership, versions, audit and related records in the same transaction.
def update_where(name,table,where,values,extra=None,inc_version=True):
    return db(name,'update',table,'affected',fields=values,conditions=cond(where)+(extra or []),
              **(dict(increments=dict(row_version='1')) if inc_version else {}))


def locked_event(operation,right='can_edit',fresh='version',prior='again',local=False):
    return [call('access','event_access',dict(event_id=body_event)),
            *([check('home',ac('tenant_id',cmp(tenant)),outside)] if local else []),
            begin(operation,body_event,ac('tenant_id')),replay(prior,'authorized'),
            check('authorized',ac(right),permitted),check('active',ac('event.state',cmp('active')),active),
            expected(),clock()]


def event_mutation(name,fields,where=None):
    return [update_where(name,'cal_event',where or dict(tenant_id=owner,id=row('id'),row_version=row('row_version')),
        dict(**fields,updated_at=p('at'))),one(name)]


row=lambda k,*ops:p('event.'+k,*ops)
reference=obj(dict(id=uuid,version=version))
committed=dict(id=row('public_id'),version=row('row_version',as_number,proc('integer_add',1)))
edit_input=dict(event=any_object,body=any_object,at=string)
edit_params=dict(event=ac('event'),body=p('body'),at=now)
def done_edit(operation):
    return recorded(operation,row('id'),row('calendar_id'),row('public_id'),committed['version'],subject=True)


def reread(f='event_replay',event_id=body_event):
    return call('again',f,dict(event_id=event_id))


def change_args(name):
    return call('change',name,edit_params,scope(body_event))


epk=dict(tenant_id=owner,event_id=row('id'))
occ_scope=dict(tenant_id=owner,occurrence_id=occrow('id'))
fragment('event_stop_reminders',obj(dict(occurrence=any_object,at=string)),saved,[
    update_where('stop','cal_reminder',dict(**occ_scope,state='pending'),dict(state='cancelled',updated_at=p('at')))
],done)
fragment('event_release_room',obj(dict(occurrence=any_object,at=string)),obj(dict(room=nullable)),[
    listed('latest','cal_booking',booking_fields,occ_scope,1,'decided_at','DESC',
        [compare_on('state','state','IN',['pending_approval','confirmed','conflict'])]),
    branch('known',b('latest.datas.length',cmp(1)),'room',None),
    read('room','cal_room',room_fields,dict(tenant_id=owner,id=b('latest.datas[0].room_id')),'update'),exists('room',invalid_room),
    read('prior','cal_booking',booking_fields,dict(tenant_id=owner,id=b('latest.datas[0].id')),'update'),exists('prior',cas),
    check('matched',b('prior.data.row_version',cmp(b('latest.datas[0].row_version'))),cas),
    branch('pending',b('prior.data.state',cmp('pending_approval')),'invalidate','release'),
    update_where('invalidate','cal_booking',dict(tenant_id=owner,id=b('prior.data.id')),
        dict(state='invalidated',decided_at=p('at'),updated_at=p('at'))),
    one('invalidate',nextBlock=None),
    update_where('release','cal_booking',dict(tenant_id=owner,id=b('prior.data.id')),
        dict(state='released',decided_at=p('at'),updated_at=p('at'))),one('release')
],responses=dict(known_no=dict(room=None),invalidate_one=dict(room=b('room.data')),release_one=dict(room=b('room.data'))))
notice_fields=dict(tenant_id=owner,recipient_tenant_id=p('person.attendee_tenant_id'),recipient_member_id=p('person.attendee_member_id'),
        kind=p('kind'),public_id=uid,event_id=public,event_key=uid)
fragment('event_notify_person',obj(dict(person=any_object,kind=string,event_id=ident)),saved,[
    random(),create('notice','cal_notification',notice_fields)
],done)
fragment('event_notify',obj(dict(event_id=ident,kind=string)),saved,[
    listed('people','cal_attendee','attendee_tenant_id attendee_member_id',dict(tenant_id=owner,event_id=public,left_at=None),201),
    check('bounded',b('people.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED'),
    loop('notify',b('people.datas'),'event_notify_person',dict(person=i,kind=p('kind'),event_id=public),200,None)
],done)
def updates(kind):
    return call('notify','event_notify',dict(kind=kind,event_id=row('id')))


def time_values(src):
    return dict(time_kind=src('time.kind'),timezone=src('time.timezone'),start_at=src('time.start_at',optional()),
       end_at=src('time.end_at',optional()),start_date=src('time.start_date',optional()),end_date=src('time.end_date',optional()))


def event_patch(src,prior):
    return dict(title=src('title',optional(prior('title')),'trim'),description_ast=src('description',optional(prior('description_ast'))),
        **{k:src(k,optional(prior(k))) for k in 'meeting_url location availability visibility attendee_edit attendee_invite attendee_list'.split()})


def set_event_time(body):
    return dict(**time_values(body),schedule_version=row('schedule_version',inc()))


def stop_occurrence():
    return [call('stop','event_stop_reminders',dict(occurrence=p('occurrence'),at=p('at'))),
            call('release','event_release_room',dict(occurrence=p('occurrence'),at=p('at')))]


next_version=row('schedule_version',inc())
new_title=body('title',optional(row('title')),'trim')
fragment('event_retime',obj(dict(**edit_input,occurrence=any_object)),saved,[
    *stop_occurrence(),
    update_where('move','cal_occurrence',dict(tenant_id=owner,id=occrow('id'),row_version=occrow('row_version')),
        dict(**time_values(body),schedule_version=next_version,snapshot_title=new_title,updated_at=p('at'))),one('move'),
    read('shifted','cal_occurrence',ofields,dict(tenant_id=owner,id=occrow('id'))),exists('shifted'),
    branch('room',b('release.result.room','not_null'),'timed',None),
    branch('timed',body('time.kind',cmp('timed')),'offer',None),
    call('offer','booking_reserve',dict(event=p('event'),occurrence=b('shifted.data'),room=b('release.result.room'),
         key=occrow('public_id'),at=p('at')))
],done)
fragment('event_write_update',obj(edit_input),reference,[
    call('verify','event_content',dict(body=dict(title=new_title,description=body('description',optional(row('description_ast'))),
        meeting_url=body('meeting_url',optional(row('meeting_url')))))),
    branch('retime',present('body.time'),'when','text'),
    call('when','event_validate_time',dict(time=body('time'))),
    read('rule','cal_recurrence','id',epk),check('ordinary',b('rule.data','not_null',cmp(False)),rule_err),
    read('occurrence','cal_occurrence',ofields,epk,'update'),exists('occurrence'),
    call('shift','event_retime',dict(event=p('event'),body=p('body'),at=p('at'),occurrence=b('occurrence.data'))),
    update_where('reset','cal_attendee',dict(**epk,left_at=None),dict(response='needs_action',responded_at=None,updated_at=p('at')),
       [compare_on('organizer','attendee_member_id','NEQ',row('organizer_member_id'))]),
    *event_mutation('edit',dict(**event_patch(body,row),**set_event_time(body))),
    branch('updated',p('body.time.kind',cmp('all_day')),'room','notify'),
    dict(update_where('room','cal_room_request',epk,dict(stopped_at=p('at'),updated_at=p('at'))),nextBlock='notify'),
    *event_mutation('text',event_patch(body,row)),
    update_where('rename','cal_occurrence',dict(**epk,state='active'),dict(snapshot_title=new_title,updated_at=p('at'))),
    updates('change'),done_edit('eventUpdate')
],committed)
command('eventUpdate','EventSave',[
    *locked_event('eventUpdate'),change_args('event_write_update'),finish(b('change.result')),reread()
],response=b('again.result'))

# Only calendar editors on both sides may move a series. An invited editor alone cannot.
fragment('event_write_move',obj(dict(**edit_input,destination=ident)),reference,[
    check('distinct',p('destination',cmp(row('calendar_id'),'ne')),invalid),
    *event_mutation('move',dict(calendar_id=p('destination'))),
    updates('change'),done_edit('eventMove')
],committed)
command('eventMove','Event',[
    *locked_event('eventMove'),
    call('source','access',dict(calendar_id=ac('facts.calendar_public_id'))),check('editor',b('source.result.can_edit'),permitted),
    call('target','access',dict(calendar_id=body('target_calendar_id'))),check('target_edit',b('target.result.can_edit'),permitted),
    check('same_tenant',b('target.result.tenant_id',cmp(ac('tenant_id'))),outside),
    check('confirmed',body('confirm_audience_expansion'),invalid),
    call('change','event_write_move',dict(**edit_params,destination=b('target.result.id')),scope(body_event)),
    finish(b('change.result')),call('again','event_get',dict(body=dict(event_id=body_event)))
],response=b('again.result'))
invalid_user='INVALID_ORGANIZER'
new_user=p('member_id')
fragment('event_accept_organizer',obj(dict(member_id=ident,event_id=ident,at=string)),saved,[
    read('attendee','cal_attendee','id',dict(tenant_id=tenant,event_id=public,attendee_member_id=new_user),'update'),
    branch('existing',b('attendee.data','not_null'),'accept','capacity'),
    update_where('accept','cal_attendee',dict(tenant_id=tenant,id=b('attendee.data.id')),
        dict(response='accepted',responded_at=p('at'),left_at=None,updated_at=p('at'))),one('accept',nextBlock=None),
    listed('capacity','cal_attendee','id',dict(tenant_id=tenant,event_id=public,left_at=None),200),
    check('bounded',b('capacity.datas.length',cmp(200,'lt')),'LIMIT_EXCEEDED'),
    random(),create('invite','cal_attendee',dict(public_id=uid,tenant_id=tenant,event_id=public,
       attendee_tenant_id=tenant,attendee_member_id=new_user,response='accepted',responded_at=p('at')))
],done)
transfer_member=b('person.result.member_id')
command('organizerTransfer','Event',[
    *locked_event('organizerTransfer','organizer',local=True),
    check('confirm',body('confirm'),invalid),
    check('tenant',body('new_organizer.tenant_id',cmp(ac('facts.tenant_public_id'))),invalid_user),
    call('person','participant',dict(identity=body('new_organizer'))),check('different',b('person.result.member_id',cmp(member,'ne')),invalid_user),
    branch('owner',b('person.result.member_id',cmp(ac('facts.owner_member_id'))),'organizer','grant'),
    read('grant','cal_grant','role',dict(tenant_id=tenant,calendar_id=ac('calendar_id'),subject_tenant_id=tenant,subject_member_id=transfer_member,revoked_at=None),'update'),
    exists('grant',invalid_user),branch('manager',b('grant.data.role',cmp('manager')),'organizer','editor'),
    check('editor',b('grant.data.role',cmp('editor')),invalid_user),
    call('organizer','event_accept_organizer',dict(member_id=transfer_member,event_id=ac('id'),at=now)),
    update_where('assign','cal_event',dict(tenant_id=tenant,id=ac('id'),row_version=ac('row_version')),
        dict(organizer_member_id=transfer_member,updated_at=now)),one('assign'),
    *notice('notify','change',ac('id'),transfer_member,tenant),
    recorded('organizerTransfer',ac('id'),ac('calendar_id'),body_event,ac('row_version',as_number,proc('integer_add',1))),
    finish(dict(id=body_event,version=ac('row_version',as_number,proc('integer_add',1)))),
    call('again','event_get',dict(body=dict(event_id=body_event)))
],response=b('again.result'))


def affected_rows(name,filters=None):
    return listed(name,'cal_occurrence',ofields,dict(**epk,state='active'),201,'original_key','ASC',filters)


fragment('event_selection',obj(dict(event=any_object,body=any_object)),obj(dict(items=array(),all=boolean)),[
    read('rule','cal_recurrence',rfields,epk),
    branch('all',body('scope',cmp('all')),'every','key'),
    affected_rows('every'),check('complete',b('every.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED',nextBlock=None),
    check('key',present('body.original_key'),invalid),
    read('anchor','cal_occurrence',ofields,dict(**epk,original_key=body('original_key'))),exists('anchor'),
    check('active',b('anchor.data.state',cmp('active')),active),
    branch('series',b('rule.data','not_null'),'single',None),
    branch('single',body('scope',cmp('single')),None,'following'),
    affected_rows('following',[compare_on('key','original_key','GE',body('original_key'))]),
    check('bounded',b('following.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED')
],responses=dict(complete=dict(items=b('every.datas'),all=True),series_no=dict(items=[b('anchor.data')],all=True),
    single_yes=dict(items=[b('anchor.data')],all=False),bounded=dict(items=b('following.datas'),all=False)))
fragment('event_cancel_one',obj(dict(occurrence=any_object,at=string)),saved,[
    *stop_occurrence(),
    update_where('cancel','cal_occurrence',dict(tenant_id=owner,id=occrow('id'),row_version=occrow('row_version')),
        dict(state='cancelled',updated_at=p('at'))),one('cancel')
],done)
fragment('event_exception',obj(dict(occurrence=any_object,patch=any_object,at=string)),saved,[
    read('present','cal_exception','id',dict(tenant_id=owner,event_id=occrow('event_id'),original_key=occrow('original_key')),'update'),
    branch('existing',b('present.data','not_null'),'change','uuid'),
    update_where('change','cal_exception',dict(tenant_id=owner,id=b('present.data.id')),dict(patch=p('patch'),updated_at=p('at'))),
    one('change',nextBlock=None),random(),
    create('create','cal_exception',dict(public_id=uid,tenant_id=owner,event_id=occrow('event_id'),original_key=occrow('original_key'),patch=p('patch')))
],done)
fragment('event_write_cancel',obj(edit_input),reference,[
    call('selection','event_selection',dict(event=p('event'),body=p('body'))),
    loop('cancel',b('selection.result.items'),'event_cancel_one',dict(occurrence=i,at=p('at')),200,'whole'),
    branch('whole',b('selection.result.all'),'close','partial'),
    *event_mutation('close',dict(state='cancelled',cancelled_at=p('at'))),
    dict(update_where('stop','cal_room_request',epk,dict(stopped_at=p('at'),updated_at=p('at'))),nextBlock='notify'),
    *event_mutation('partial',{}),
    branch('future',body('scope',cmp('following')),'cutoff','instance'),
    dict(update_where('cutoff','cal_recurrence',epk,dict(cutoff_key=body('original_key'),updated_at=p('at'))),nextBlock='notify'),
    call('instance','event_exception',dict(occurrence=b('selection.result.items[0]'),patch=dict(state='cancelled'),at=p('at'))),
    updates('cancellation'),done_edit('eventCancel')
],committed)
mutation_response=dict(prior_yes=dict(id=ref,version=b('receipt.result.result.version'),replayed=True),
                       finish=dict(id=b('change.result.id'),version=b('change.result.version'),replayed=False))
command('eventCancel','Mutation',[
    *locked_event('eventCancel','can_cancel',prior=None),change_args('event_write_cancel'),finish(b('change.result'))
],responses=mutation_response)
fragment('event_copy_target',obj(dict(body=any_object)),obj(dict(id=uuid)),[
    branch('target',present('body.target_calendar_id'),None,'primary'),
    read('primary','cal_calendar','public_id',dict(tenant_id=tenant,owner_member_id=member,kind='primary',archived_at=None)),
    exists('primary','CALENDAR_UNAVAILABLE')
],responses=dict(target_yes=dict(id=body('target_calendar_id')),primary_present=dict(id=b('primary.data.public_id'))))
fragment('event_copy_candidates',obj(dict(body=any_object,source=any_object)),obj(dict(items=array())),[
    branch('confirmed',body('confirm_attendees'),'override',None),
    branch('override',present('body.overrides.attendees'),None,None)
],responses=dict(confirmed_no=dict(items=[]),override_yes=dict(items=body('overrides.attendees')),
    override_no=dict(items=p('source.attendees',proc('array_map',dict(fields=dict(identity=dict(pointer='/identity'),participation=dict(pointer='/participation'))))))))
fragment('event_copy_files',obj(dict(event_id=ident)),obj(dict(items=array(maximum=20))),[
    listed('files','cal_attachment','public_id',dict(tenant_id=owner,event_id=public,removed_at=None),21),
    check('bounded',b('files.datas.length',cmp(20,'le')),'LIMIT_EXCEEDED')
],dict(items=b('files.datas')))
fragment('event_copy_payload',obj(dict(source=any_object,body=any_object,target=uuid)),create_body,[
    call('people','event_copy_candidates',dict(body=p('body'),source=p('source'))),
    coalesce('meeting',body('overrides.meeting_url',optional(p('source.meeting_url',optional()))),'meeting_url'),
    coalesce('room',body('overrides.room_id',optional()),'room_id'),
    merge('payload',dict(calendar_id=p('target'),attendees=b('people.result.items'),
       confirm_person_conflicts=body('overrides.confirm_person_conflicts',optional(False)),
       **{k:body('overrides.'+k,optional(p('source.'+k))) for k in
          'title description location time visibility availability attendee_edit attendee_invite attendee_list'.split()}),
       b('meeting.result.fields'),b('room.result.fields'))
],b('payload.result'))
command('eventCopy','EventSave',[
    *locked(),call('source','event_access',dict(event_id=body_event)),
    call('destination','event_copy_target',dict(body=p('body'))),
    call('target','access',dict(calendar_id=b('destination.result.id'))),check('edit',b('target.result.can_edit'),permitted),
    check('local',b('target.result.tenant_id',cmp(tenant)),outside),
    check('owner',b('source.result.tenant_id',cmp(tenant)),outside),
    begin('eventCopy',body_event),replay('again','read'),reread(event_id=ref).copy()|dict(nextBlock=None),
    call('read','event_get',dict(body=dict(event_id=body_event,original_key=body('original_key')))),
    call('payload','event_copy_payload',dict(source=b('read.result'),body=p('body'),target=b('destination.result.id'))),
    call('files','event_copy_files',dict(event_id=b('source.result.id')),scope(body_event)),
    call('create','event_insert',dict(body=b('payload.result'),calendar_id=b('target.result.id'))),
    loop('copy',b('files.result.items'),'attachment_copy',dict(source_event_id=body_event,target_event_id=b('create.result.event.id'),
        source_attachment_id=item('public_id')),20,'copied'),
    call('copied','event_replay',dict(event_id=b('create.result.event.id'))),
    finish(dict(id=b('copied.result.event.id'),version=b('copied.result.event.version')))
],responses=dict(again=b('again.result'),finish=b('copied.result')))


# User preferences and conflict confirmation run under the original authenticated actor.
fragment('event_person_window',obj(dict(person=any_object,time=any_object)),saved,[
    call('busy','busy_subject',dict(identity=p('person.identity'),timezone=time('timezone'),
        start_at=time('start_at'),end_at=time('end_at'),exclude_event_id=None)),
    check('confirmed',b('busy.result.busy_blocks.length',cmp(0)),invalid)
],done)
fragment('event_conflicts',obj(dict(body=any_object)),saved,[
    branch('confirmed',body('confirm_person_conflicts',optional(False)),None,'timed'),
    branch('timed',body('time.kind',cmp('timed')),'people',None),
    loop('people',body('attendees',optional([])),'event_person_window',dict(person=i,time=body('time')),199,None)
],done)
fragment('event_default_reminder',obj(dict(occurrence=any_object,prefs=any_object,at=string,event_id=uuid)),saved,[
    branch('timed',occrow('time_kind',cmp('timed')),'minutes','days'),
    loop('minutes',p('prefs.reminders',proc('array_filter',dict(properties=dict(kind=dict(const='before'))))),'reminder_register',
         dict(occurrence=p('occurrence'),spec=i,now=p('at'),event_id=public),10,None),
    loop('days',p('prefs.reminders',proc('array_filter',dict(properties=dict(kind=dict(const='all_day'))))),'reminder_register',
         dict(occurrence=p('occurrence'),spec=i,now=p('at'),event_id=public),10,None)
],done)
fragment('event_default_reminders',obj(dict(occurrences=array(),event_id=uuid,at=string)),saved,[
    call('preferences','preferences'),
    branch('enabled',b('preferences.result.reminders_enabled'),'notify',None),
    branch('notify',b('preferences.result.notifications_enabled'),'days',None),
    loop('days',p('occurrences'),'event_default_reminder',dict(occurrence=i,prefs=b('preferences.result'),at=p('at'),event_id=public),200,None)
],done)


# One durable wake-up per room and civil day. The service, not the job payload,
# derives the authoritative date, refuses future requests and rechecks the lock.
def upsert_once(name,table,fields,keys):
    return db(name,'upsert',table,'uuid',fields=fields,idField='public_id',conflictFields=keys,conflictAction='doNothing')


def booking_queue_inputs(tenant_argument):
    return dict(public_id=uid,tenant_id=tenant_argument,dedupe_key=p('payload.event_key'),source_event_id=p('payload.event_key'),
        kind='calendar.booking',available_at=p('at'),payload=p('payload'),max_attempts=5)


queue_payload=obj(dict(room_id=uuid,event_key=key,generation=ident))
fragment('calendar_booking_queue',obj(dict(tenant_id=ident,payload=queue_payload,at=string)),saved,[
    random(),upsert_once('queue','platform_job',booking_queue_inputs(p('tenant_id')),['kind','dedupe_key'])
],done,module='platformjobs')
fragment('booking_next',obj(dict(rule=any_object)),obj(dict(at=string)),[
    call('page','event_series',dict(page=p('rule',generate(limit=1))))
],dict(at=b('page.result.items[0].instant')),transaction=None)
fragment('booking_enqueue',obj(dict(room=any_object,day=string)),saved,[
    call('point','booking_next',dict(rule=dict(frequency='daily',interval=1,timeZone=room('timezone'),count=1,
            anchor=dict(template='{{params.day}}T00:10')))),
    call('save','platformjobs__calendar_booking_queue',dict(tenant_id=room('tenant_id'),at=b('point.result.at'),payload=dict(
        room_id=room('public_id'),generation=room('row_version'),event_key=dict(template='calendar.booking:{{params.room.public_id}}:{{params.day}}'))))
],done)
fragment('booking_tomorrow',obj(dict(room=any_object,today=string)),saved,[
    call('job','booking_enqueue',dict(room=p('room'),day=day_end('today',1)))
],done)


def time_window(name,start,end,timezone,busy=None):
    return call(name,'time_windows',dict(input=dict(operation='window',timezone=timezone,weekly=[],
        start_at=start,end_at=end,busy=[] if busy is None else busy)))


def parse_rule_window(timed):
    return generate(limit=200,**dict({'from':p('window.start_at' if timed else 'window.start'),
                                    'to':p('window.end_at' if timed else 'window.end')}))


fragment('event_window_series',obj(dict(event=any_object,recurrence=any_object,window=any_object)),obj(dict(items=array())),[
    call('definition','recurrence_definition',dict(event=p('event'),recurrence=p('recurrence'))),
    branch('timed',row('time_kind',cmp('timed')),'points','days'),
    call('points','event_limited_page',dict(page=b('definition.result.definition',parse_rule_window(True))),nextBlock=None),
    call('days','event_limited_page',dict(page=b('definition.result.definition',parse_rule_window(False))))
],responses=dict(points=b('points.result'),days=b('days.result')),transaction=None)
fragment('event_limited_page',obj(dict(page=any_object)),obj(dict(items=array())),[
    check('complete',p('page.nextCursor','not_null',cmp(False)),'LIMIT_EXCEEDED')
],dict(items=p('page.items')),transaction=None)
fragment('event_ensure_occurrence',obj(dict(event=any_object,moment=any_object,cutoff=dict(type=['string','null']),at=string)),saved,[
    branch('bounded',p('cutoff','not_null'),'within','known'),
    branch('within',moment('local',cmp(p('cutoff'),'lt')),'known',None),
    read('known','cal_occurrence','id',occ_default),
    branch('present',b('known.data','not_null'),None,'add'),
    call('add','event_materialize',dict(moment=p('moment'),event=p('event'),at=p('at')))
],done)
fragment('event_window_fill',obj(dict(event=any_object,window=any_object,at=string)),saved,[
    branch('live',row('state',cmp('active')),'rule',None),
    read('rule','cal_recurrence',rfields,dict(tenant_id=row('tenant_id'),event_id=row('id'))),
    branch('repeat',b('rule.data','not_null'),'series',None),
    call('series','event_window_series',dict(event=p('event'),recurrence=b('rule.data'),window=p('window'))),
    loop('materialize',b('series.result.items'),'event_ensure_occurrence',dict(event=p('event'),moment=i,cutoff=b('rule.data.cutoff_key'),at=p('at')),200,None)
],done)

service_denied='SERVICE_FORBIDDEN'
day=body('local_date')
scope_tenant=p('actor.tenantId')
provider='mokelay.calendar.booking'
run_params=dict(room=any_object,window=any_object,at=string,key=key)
fragment('booking_roll_item',obj(booking_params),saved,[
    branch('future',occrow('start_at',cmp(p('at'),'gt','datetime')),'prior',None),
    listed('prior','cal_booking','id',dict(tenant_id=room('tenant_id'),occurrence_id=occrow('id')),1),
    branch('handled',b('prior.datas.length',cmp(0)),'offer',None),
    call('offer','booking_reserve',{k:p(k)for k in booking_params})
],done)
fragment('booking_roll_event',obj(dict(request=any_object,**run_params)),saved,[
    read('event','cal_event',efields,dict(tenant_id=room('tenant_id'),id=p('request.event_id'),state='active')),
    branch('active',b('event.data','not_null'),'calendar',None),
    read('calendar','cal_calendar','id',dict(tenant_id=room('tenant_id'),id=b('event.data.calendar_id'),archived_at=None)),
    branch('live',b('calendar.data','not_null'),'fill',None),
    call('fill','event_window_fill',dict(event=b('event.data'),window=p('window'),at=p('at'))),
    listed('items','cal_occurrence',ofields,dict(tenant_id=room('tenant_id'),event_id=p('request.event_id'),state='active',time_kind='timed'),
        201,'start_at','ASC',[compare_on('start','start_at','GE',p('window.start_at')),compare_on('end','start_at','LT',p('window.end_at'))]),
    check('bounded',b('items.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED'),
    loop('occupy',b('items.datas'),'booking_roll_item',dict(event=b('event.data'),occurrence=i,room=p('room'),key=p('key'),at=p('at')),200,'same'),
    read('same','cal_event','id',dict(tenant_id=room('tenant_id'),id=p('request.event_id'),state='active',row_version=b('event.data.row_version'))),
    exists('same',cas),
    update_where('advance','cal_room_request',dict(tenant_id=room('tenant_id'),id=p('request.id'),row_version=p('request.row_version'),stopped_at=None),
        dict(last_scanned_date=p('window.start'),updated_at=p('at'))),one('advance')
],done)
room_data=lambda k,*ops:b('room.data.'+k,*ops)
run_lookup=dict(kind='rolling',scope_key=body('room_id'),period_key=day)
window=dict(start=day,end=b('horizon.result.until'),start_at=b('span.result.data.start_at'),end_at=b('span.result.data.end_at'))
inbox_key=dict(provider=provider,event_key=body('event_key'))
command('bookingRollForward','Mutation',[
    check('certificate',t('service.authentication',cmp('mtls')),service_denied),
    check('binding',t('service.binding',cmp('calendar.booking.roll_forward')),service_denied),
    check('actor',p('actor.provider',cmp('scheduler')),service_denied),
    read('room','cal_room',room_fields+' row_version',dict(tenant_id=scope_tenant,public_id=body('room_id')),'update'),exists('room',service_denied),clock(),
    check('today',body('local_date',cmp(b('clock.data.at',asdate(room_data('timezone'))))),invalid),
    random('inbox_id'),upsert_once('once','cal_inbox',dict(public_id=b('inbox_id.value'),tenant_id=scope_tenant,**inbox_key,
         source_version=room_data('row_version'),request_hash=hashed('params.body'),processed_at=now),['provider','event_key']),
    read('inbox','cal_inbox','request_hash',dict(tenant_id=scope_tenant,**inbox_key),'update'),
    exists('inbox',conflict),check('same',b('inbox.data.request_hash',cmp(hashed('params.body'))),conflict),
    read('run','cal_job_run','id public_id state row_version',dict(tenant_id=scope_tenant,**run_lookup),'update'),
    branch('prior',b('run.data','not_null'),None,'uuid'),
    random(),create('insert','cal_job_run',dict(tenant_id=scope_tenant,public_id=uid,**run_lookup,state='running',
       lease_until=b('clock.data.at',proc('datetime_normalize',60)))),
    call('horizon','booking_horizon',dict(day=day)),
    time_window('span',day,b('horizon.result.until'),room_data('timezone')),
    listed('requests','cal_room_request','id event_id row_version',dict(tenant_id=scope_tenant,room_id=room_data('id'),stopped_at=None),1000),
    check('bounded',b('requests.datas.length',cmp(1000,'lt')),'LIMIT_EXCEEDED'),
    loop('advance',b('requests.datas'),'booking_roll_event',dict(request=i,room=b('room.data'),window=window,at=now,key=body('event_key')),999,'schedule'),
    branch('schedule',b('requests.datas.length',cmp(0,'gt')),'tomorrow','finish'),
    call('tomorrow','booking_tomorrow',dict(room=b('room.data'),today=day)),
    update_where('finish','cal_job_run',dict(public_id=uid,tenant_id=scope_tenant,state='running'),
        dict(state='completed',cursor=b('horizon.result.until'),finished_at=now,updated_at=now)),one('finish')
],responses=dict(prior_yes=dict(id=b('run.data.public_id'),version=b('run.data.row_version',as_number),replayed=True),
    finish_one=dict(id=uid,version=2,replayed=False)))


# Reuse the established authenticated Worker lease protocol. Pin the job kind,
# room UUID and scheduler identity independently of request parameters.
def source_graph(name):
    return json.loads((frags/(name+'.json')).read_text())


def load_booking(name):
    original=json.dumps(source_graph(name))
    return json.loads(original.replace('calendar.reminder','calendar.booking').replace('calendar_reminder','calendar_booking')
        .replace('calendar__reminder','calendar__booking').replace('reminder_id','room_id').replace('REMINDER_RETRY','BOOKING_RETRY')
        .replace('lark.calendar.bookingDispatch','lark.calendar.bookingRollForward'))


service_job=load_booking('platformjobs__calendar_reminder_lease')
service_job['inputSchema']['properties']['payload']=queue_payload
service_job['blocks'][-1]=dict(check('key',p('payload.event_key',proc('regex',[r'^calendar[.]booking:[a-f0-9-]{36}:[0-9]{4}-[0-9]{2}-[0-9]{2}$','test'])),service_denied),nextBlock=None)
save(frags/(service_job['uuid']+'.json'),service_job)
job_receipt=obj(dict(room_id=uuid,state=dict(enum=['accepted','skipped','retry'])))
contract('booking.job',queue_payload)
contract('booking.receipt',job_receipt)
job_spec=json.loads((assets/'jobs/calendar.reminder.json').read_text().replace('reminder','booking'))
save(assets/'jobs/calendar.booking.json',job_spec)


def lease_validation(phase):
    return [check('phase',t('job.phase',cmp(phase)),service_denied),
            call('lease','platformjobs__calendar_booking_lease',dict(payload=p('payload'))),
            read('room','cal_room',room_fields,dict(tenant_id=tenant,public_id=p('payload.room_id'))),
            exists('room',service_denied)]


fragment('booking_plan',obj(dict(payload=queue_payload)),obj(dict(send=boolean,day=string)),[
    *lease_validation('prepare'),clock()
],dict(send=room_data('enabled','boolean_value'),day=b('clock.data.at',asdate(room_data('timezone')))))
worker=load_booking('calendar__reminder_prepare')
worker['inputSchema']['properties']['payload']=queue_payload
dispatch=next(n for n in worker['blocks'] if n['uuid']=='dispatch')
dispatch['inputs']['body']['local_date']=b('plan.result.day')
save(frags/(worker['uuid']+'.json'),worker)
job_result=load_booking('calendar__reminder_commit')['resultSchema']
job_success=dict(job=dict(state='success'))
job_retry=dict(job=dict(state='retry',code='BOOKING_RETRY',delaySeconds=10))
fragment('booking_commit',obj(dict(payload=queue_payload,prepared=obj(dict(result=job_receipt)))),job_result,[
    *lease_validation('commit'),
    check('key',p('prepared.result.room_id',cmp(p('payload.room_id'))),service_denied),
    branch('disabled',room_data('enabled','boolean_value',cmp(False)),None,'clock'),
    clock(),read('run','cal_job_run','id',dict(tenant_id=tenant,kind='rolling',scope_key=p('payload.room_id'),
         period_key=b('clock.data.at',asdate(room_data('timezone'))),state='completed')),
    branch('observed',b('run.data','not_null'),None,None)
],responses=dict(disabled_yes=job_success,observed_yes=job_success,observed_no=job_retry))


fragment('booking_room_access',obj(dict(room_id=uuid,start_at=string,end_at=string,actor_member_id=ident)),obj(dict(allowed=boolean)),[
    read('resource','cal_room','id public_id tenant_id enabled timezone opening_hours max_duration_minutes horizon_days allowed_members booking_scope_id',
         dict(public_id=p('room_id')),'update'),exists('resource',invalid_room),
    call('audience','room_audience',dict(room=b('resource.data'),actor_member_id=p('actor_member_id'))),
    branch('granted',b('audience.result.allowed'),'time',None),
    call('time','room_time_allowed',dict(room=b('resource.data'),start_at=p('start_at'),end_at=p('end_at')))
],responses=dict(granted_no=dict(allowed=False),time=dict(allowed=b('time.result.allowed'))))


# Lists share one authorized, deduplicated candidate graph. Opaque busy blocks
# never enter text matching or visible count/cursor values.
filters='start end timezone search calendar_id include_cancelled include_declined limit'.split()
def timeline_filters():
    defaults=dict(search='',calendar_id=None,include_declined=False,include_cancelled=False,limit=50)
    return {k:body(k,optional(defaults[k])) if k in defaults else body(k)for k in filters}


def ordering():
    return proc('array_sort',dict(keys=[dict(pointer='/at',type='datetime'),dict(pointer='/id',type='string')]))


def extract(name,field,*ops):
    return b(name+'.results',proc('array_map','/'+field),proc('array_filter',dict(type='object')),*ops)


window_out=obj(dict(items=array(),busy=array()))
blank=dict(items=[],busy=[])
suppressed=dict(item=None,busy=None)
slot_result=obj(dict(item=nullable,busy=nullable))
window_params=dict(body=any_object,window=any_object,access=any_object,searching=boolean,at=string)
window_values=lambda:{k:p(k) for k in window_params}
fragment('event_window_time',obj(dict(occurrence=any_object)),obj(dict(start_at=string,end_at=string)),[
    branch('timed',occrow('time_kind',cmp('timed')),None,'day'),
    time_window('day',occrow('start_date'),occrow('end_date'),occrow('timezone'))
],responses=dict(timed_yes=dict(start_at=occrow('start_at'),end_at=occrow('end_at')),
    day=dict(start_at=b('day.result.data.start_at'),end_at=b('day.result.data.end_at'))),transaction=None)
fragment('event_window_response',obj(dict(person=nullable,event_id=ident,occurrence=any_object)),obj(dict(response=string)),[
    branch('participating',p('person','not_null'),'lookup',None),
    call('lookup','event_response',dict(event_id=public,occurrence=p('occurrence'),member_id=member,tenant_id=tenant,fallback=p('person.response')))
],responses=dict(participating_no=dict(response='needs_action'),lookup=dict(response=b('lookup.result.response'))))
fragment('event_window_booking',obj(dict(occurrence=any_object)),obj(dict(state=string)),[
    listed('booking','cal_booking','id state',dict(tenant_id=owner,occurrence_id=occrow('id')),1,'decided_at','DESC'),
    branch('known',b('booking.datas.length',cmp(1)),None,None)
],responses=dict(known_no=dict(state='not_reserved'),known_yes=dict(state=b('booking.datas[0].state'))))
fragment('event_window_match',obj(dict(event_id=ident,occurrence=any_object,query=string)),obj(dict(match=boolean)),[
    db('search','read','cal_event','data',fields=['id'],conditions=[*cond(dict(tenant_id=owner,id=public)),
       dict(group=True,groupType='OR',groups=[compare_on('match',k,'CONTAINS',p('query'))for k in ['title','description_ast','location']])]),
    branch('root',b('search.data','not_null'),None,'specific'),
    db('specific','read','cal_exception','data',fields=['id'],conditions=[
       *cond(dict(tenant_id=owner,event_id=public,original_key=occrow('original_key'))),
       compare_on('match','patch','CONTAINS',p('query'))])
],responses=dict(root_yes=dict(match=True),specific=dict(match=b('specific.data','not_null'))))
witem=dict(**window_params,person=nullable,event=any_object,occurrence=any_object)
fragment('event_window_slot',obj(witem),slot_result,[
    branch('active',occrow('state',cmp('active')),'reply','include_cancelled'),
    branch('include_cancelled',body('include_cancelled'),'reply',None),
    call('reply','event_window_response',dict(person=p('person'),event_id=row('id'),occurrence=p('occurrence'))),
    branch('left',b('reply.result.response',cmp('left')),None,'declined'),
    branch('declined',b('reply.result.response',cmp('declined')),'include_declined','time'),
    branch('include_declined',body('include_declined'),'time',None),
    call('time','event_window_time',dict(occurrence=p('occurrence'))),
    branch('access',p('access.can_read'),'search','busy'),
    branch('busy',row('availability',cmp('busy')),'occupied',None),
    branch('occupied',occrow('state',cmp('active')),None,None),
    branch('search',p('searching'),'term','view'),
    branch('term',body('search',cmp('')),'view','text'),
    call('text','event_window_match',dict(event_id=row('id'),occurrence=p('occurrence'),query=body('search'))),
    branch('matches',b('text.result.match'),'view',None),
    call('view','event_time_view',dict(row=p('occurrence'))),
    call('booking','event_window_booking',dict(occurrence=p('occurrence')))
],responses={**{k:suppressed for k in ['include_cancelled_no','left_yes','include_declined_no','busy_no','occupied_no','matches_no']},
    'occupied_yes':dict(item=None,busy=b('time.result')),
    'booking':dict(busy=None,item=dict(at=b('time.result.start_at'),id=occrow('public_id'),value=dict(
        id=occrow('public_id'),event_id=row('public_id'),original_key=occrow('original_key'),title=occrow('snapshot_title'),
        time=b('view.result.time'),state=occrow('state'),response=b('reply.result.response'),version=occrow('row_version',as_number),
        booking_state=b('booking.result.state'),capabilities=capabilities(lambda key:p('access.'+key)))))})
def interval(kind):
    timed=kind=='timed'
    start='start_at' if timed else 'start_date'
    end='end_at' if timed else 'end_date'
    return dict(group=True,groupType='AND',groups=[
        compare_on('start',start,'LT',p('window.end_at' if timed else 'window.end')),
        compare_on('end',end,'GT',p('window.start_at' if timed else 'window.start'))])


fragment('event_window_rows',obj(dict(**window_params,event=any_object)),window_out,[
    call('fill','event_window_fill',dict(event=p('event'),window=p('window'),at=p('at'))),
    read('person','cal_attendee','response',dict(**epk,attendee_tenant_id=tenant,attendee_member_id=member,left_at=None)),
    listed('instances','cal_occurrence',ofields,epk,201,'original_key','ASC',
        [dict(group=True,groupType='OR',groups=[interval('timed'),interval('all_day')])]),
    check('bounded',b('instances.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED'),
    loop('slots',b('instances.datas'),'event_window_slot',dict(**window_values(),person=b('person.data'),
        event=p('event'),occurrence=i),200,None)
],dict(items=extract('slots','item'),busy=extract('slots','busy')))
fragment('event_window_entry',obj(dict(event_id=uuid,calendar_id=uuid,body=any_object,window=any_object,searching=boolean,at=string)),window_out,[
    branch('filter',body('calendar_id','not_null'),'matches','visible'),
    branch('matches',body('calendar_id',cmp(p('calendar_id'))),'visible',None),
    call('visible','event_visibility',target_input),
    branch('busy',b('visible.result.can_busy'),'search',None),
    branch('search',p('searching'),'permitted','lock'),
    branch('permitted',b('visible.result.can_read'),'lock',None),
    call('lock','event_locked',target_input,scope(public)),call('access','event_visibility',target_input),
    branch('live',b('access.result.can_busy'),'scope',None),
    branch('scope',b('access.result.facts.calendar_public_id',cmp(p('calendar_id'))),'rows',None),
    call('rows','event_window_rows',dict(body=p('body'),window=p('window'),access=b('access.result'),event=b('lock.result.event'),
         at=p('at'),searching=p('searching')),scope(public))
],responses={**{k:blank for k in ['matches_no','busy_no','permitted_no','live_no','scope_no']},'rows':select('rows',['busy','items'])})
for search in [False,True]:
    operation='eventSearch' if search else 'occurrenceList'
    event_window=dict(start=body('start'),end=body('end'),start_at=b('window.result.data.start_at'),end_at=b('window.result.data.end_at'))
    command(operation,'OccurrencePage' if search else 'VisibleWindow',[
        call('session','session'),clock(),
        check('order',body('end',cmp(body('start'),'gt')),time_err),
        check('width',midnight('body.end',proc('datetime_diff',{'from':midnight('body.start'),'unit':'days'}),cmp(93,'le')),'RANGE_TOO_LARGE'),
        time_window('window',body('start'),body('end'),body('timezone')),
        dbfn('events','read_visible_calendar_events_after','event_id public_id calendar_public_id tenant_id',['0'],1000),
        check('budget',b('events.datas.length',cmp(1000,'lt')),'LIMIT_EXCEEDED'),
        loop('entries',b('events.datas'),'event_window_entry',dict(event_id=item('public_id'),calendar_id=item('calendar_public_id'),
            searching=search,body=timeline_filters(),window=event_window,at=now),999,'page'),
        call('page','command_page',dict(scope=operation,filters=timeline_filters(),cursor=body('cursor',optional()),
            items=b('entries.results',proc('array_map','/items'),'array_flatten',ordering()))),
        *([] if search else [time_window('busy',body('start'),body('end'),body('timezone'),
            b('entries.results',proc('array_map','/busy'),'array_flatten'))])
    ],response=b('page.result') if search else dict(**select('page',['items','next_cursor','total_visible']),busy_blocks=b('busy.result.data.blocks')))


# The preview binds the original request to the actor, event, calendar ACL,
# affected keys, existing exceptions and booking versions, with a five-minute TTL.
stale='PREVIEW_STALE'
preview_fields='id public_id request impact digest expires_at applied_at row_version'
preview_scope=dict(tenant_id=owner,kind='series',actor_tenant_id=tenant,actor_member_id=member,event_id=row('id'),calendar_id=row('calendar_id'))
preview_public=dict(id=b('saved.data.public_id'),digest=b('saved.data.digest'),expires_at=b('saved.data.expires_at'),
                    impact=b('saved.data.impact'),warnings=[])
fragment('event_digest',obj(dict(value=any_object)),obj(dict(hash=digest)),[],dict(hash=hashed('params.value')),transaction=None)
impact=lambda action,summary:dict(original_key=occrow('original_key'),action=action,summary=summary,version=occrow('row_version',as_number))
fragment('event_impact',obj(dict(body=any_object,occurrence=any_object)),definition('PreviewImpact'),[
    branch('cancel',body('cancel',optional(False)),None,'split'),
    branch('split',body('scope',cmp('following')),None,'time'),
    branch('time',present('body.patch.time'),None,None)
],responses=dict(cancel_yes=impact('cancel','取消实例并释放预订'),split_yes=impact('split','从当前锚点拆分后续系列'),
    time_yes=impact('update','时间变化将重置回复并重新验证预订'),time_no=impact('update','修改实例内容')))
fragment('event_impact_state',obj(dict(occurrence=any_object)),any_object,[
    read('exception','cal_exception','id row_version',dict(tenant_id=owner,event_id=occrow('event_id'),original_key=occrow('original_key'))),
    listed('booking','cal_booking','id row_version state',occ_scope,200)
],dict(id=occrow('id'),version=occrow('row_version'),exception=b('exception.data'),booking=b('booking.datas')))
fragment('event_preview_hash',obj(dict(body=any_object,event=any_object)),obj(dict(digest=digest,impact=array())),[
    read('calendar','cal_calendar','id acl_version row_version',dict(tenant_id=owner,id=row('calendar_id'))),exists('calendar',stale),
    read('series','cal_recurrence','row_version cutoff_key',epk),
    call('selection','event_selection',dict(event=p('event'),body=p('body'))),
    loop('summary',b('selection.result.items'),'event_impact',dict(occurrence=i,body=p('body')),200,'details'),
    loop('details',b('selection.result.items'),'event_impact_state',dict(occurrence=i),200,'bind'),
    call('bind','event_digest',dict(value=dict(body=p('body'),calendar=b('calendar.data'),series=b('series.data'),version=row('row_version'),
       actor=member,actor_tenant=tenant,affected=b('details.results'))))
],dict(digest=b('bind.result.hash'),impact=b('summary.results')))
fragment('event_preview_save',obj(dict(**edit_input,can_cancel=boolean)),definition('Preview'),[
    branch('cancel',body('cancel',optional(False)),'authorized','has_patch'),
    check('authorized',p('can_cancel'),permitted),check('unambiguous',absent('body.patch'),invalid,nextBlock='plan'),
    check('has_patch',present('body.patch'),invalid),
    check('nonempty',body('patch','canonical_json',cmp('{}','ne')),invalid),
    call('validate','event_content',dict(body=dict(title=body('patch.title',optional(row('title'))),
        description=body('patch.description',optional(row('description_ast'))),meeting_url=body('patch.meeting_url',optional(row('meeting_url')))))),
    branch('single',body('scope',cmp('single')),'rule','when'),
    check('rule',absent('body.patch.recurrence'),rule_err),
    branch('when',present('body.patch.time'),'clock','plan'),
    call('clock','event_validate_time',dict(time=body('patch.time'))),
    call('plan','event_preview_hash',dict(event=p('event'),body=p('body'))),
    random(),create('preview','cal_change_preview',dict(**preview_scope,public_id=uid,request=p('body'),impact=b('plan.result.impact'),
       digest=b('plan.result.digest'),expires_at=p('at',proc('datetime_normalize',dict(offsetSeconds=300,precision='microsecond'))))),
    read('saved','cal_change_preview',preview_fields,dict(**preview_scope,public_id=uid)),exists('saved',stale)
],preview_public)
fragment('event_preview_get',obj(dict(event=any_object,id=uuid,at=string)),definition('Preview'),[
    read('saved','cal_change_preview',preview_fields,dict(**preview_scope,public_id=p('id'))),exists('saved',stale),
    check('expiry',b('saved.data.expires_at',cmp(p('at'),'gt','datetime')),stale)
],preview_public)
command('changePreview','Preview',[
    call('access','event_access',dict(event_id=body_event)),check('authorized',ac('can_edit'),permitted),
    check('active',ac('event.state',cmp('active')),active),begin('changePreview',body_event,ac('tenant_id')),clock(),
    replay('again','version'),
    call('again','event_preview_get',dict(event=ac('event'),id=ref,at=now),scope(body_event),nextBlock=None),
    expected(),call('preview','event_preview_save',dict(**edit_params,can_cancel=ac('can_cancel')),scope(body_event)),
    finish(dict(id=b('preview.result.id'),version=1))
],responses=dict(again=b('again.result'),finish=b('preview.result')))
fragment('event_single',obj(dict(event=any_object,body=any_object,occurrence=any_object,at=string)),reference,[
    branch('time',present('body.time'),'retime','rename'),
    call('retime','event_retime',{k:p(k)for k in ['event','body','occurrence','at']},nextBlock='exception'),
    update_where('rename','cal_occurrence',dict(tenant_id=owner,id=occrow('id'),row_version=occrow('row_version')),
       dict(snapshot_title=body('title',optional(occrow('snapshot_title'))),updated_at=p('at'))),one('rename'),
    call('exception','event_exception',dict(occurrence=p('occurrence'),patch=p('body'),at=p('at'))),
    *event_mutation('event',{}),updates('change'),done_edit('changeApply')
],committed)
fragment('event_preview_apply',obj(dict(**edit_input,can_cancel=boolean)),reference,[
    read('saved','cal_change_preview',preview_fields,dict(**preview_scope,public_id=body('preview_id')),'update'),exists('saved',stale),
    check('pending',b('saved.data.applied_at','not_null',cmp(False)),stale),
    check('expires',b('saved.data.expires_at',cmp(p('at'),'gt','datetime')),stale),
    check('digest',b('saved.data.digest',cmp(body('digest'))),stale),
    call('proof','event_preview_hash',dict(body=b('saved.data.request'),event=p('event'))),
    check('same',b('proof.result.digest',cmp(body('digest'))),stale),
    update_where('consume','cal_change_preview',dict(tenant_id=owner,id=b('saved.data.id'),applied_at=None),dict(applied_at=p('at'),updated_at=p('at'))),
    one('consume',stale),
    branch('cancel',b('saved.data.request.cancel',optional(False)),'authorized','single'),
    check('authorized',p('can_cancel'),permitted),
    call('stop','event_write_cancel',dict(event=p('event'),body=b('saved.data.request'),at=p('at')),nextBlock=None),
    branch('single',b('saved.data.request.scope',cmp('single')),'anchor','series'),
    read('anchor','cal_occurrence',ofields,dict(**epk,original_key=b('saved.data.request.original_key')),'update'),exists('anchor',stale),
    call('item','event_single',dict(event=p('event'),body=b('saved.data.request.patch'),occurrence=b('anchor.data'),at=p('at')),nextBlock=None),
    call('series','event_series_change',dict(event=p('event'),body=b('saved.data.request'),at=p('at')))
],responses={k:b(k+'.result')for k in ['item','series','stop']})
preview_target=b('target.data.event_public_id')
command('changeApply','EventSave',[
    call('session','session'),dbfn('target','read_calendar_preview_target','event_public_id',[body('preview_id')]),exists('target',stale),
    call('access','event_access',dict(event_id=preview_target)),check('authorized',ac('can_edit'),permitted),
    begin('changeApply',body('preview_id'),ac('tenant_id')),
    replay('again','clock'),dict(reread(event_id=ref),nextBlock=None),
    clock(),check('active',ac('event.state',cmp('active')),stale),
    call('change','event_preview_apply',dict(**edit_params,can_cancel=ac('can_cancel')),scope(preview_target)),
    finish(b('change.result')),call('view','event_replay',dict(event_id=b('change.result.id')))
],responses=dict(again=b('again.result'),view=b('view.result')))


# A following edit cuts the original series at its civil key. Unmatched explicit
# exceptions are attached to independent events instead of losing moved/cancelled occurrences.
def field_set(src,keys):
    return {k:src(k)for k in keys.split()}


time_names='time_kind timezone start_at end_at start_date end_date'
content_names='title description_ast location meeting_url visibility availability attendee_edit attendee_invite attendee_list'
rule_names='frequency interval_value anchor_local timezone tzdb_version by_rule until_date occurrence_count duration_seconds all_day_span'
fragment('event_clone_person',obj(dict(event=any_object,person=any_object)),saved,[
    branch('organizer',row('organizer_member_id',cmp(p('person.attendee_member_id'))),'uid','new'),
    random('uid'),
    dict(create('accept','cal_attendee',dict(public_id=b('uid.value'),tenant_id=owner,event_id=row('id'),
       attendee_member_id=row('organizer_member_id'),attendee_tenant_id=owner,response='accepted',responded_at=row('created_at',optional()))),nextBlock=None),
    random('new'),create('add','cal_attendee',dict(public_id=b('new.value'),tenant_id=owner,event_id=row('id'),
       attendee_member_id=p('person.attendee_member_id'),attendee_tenant_id=p('person.attendee_tenant_id'),
       participation=p('person.participation'),response='needs_action'))
],done)
fragment('event_series_clone',obj(dict(event=any_object,fields=any_object,at=string)),obj(dict(event=any_object)),[
    random(),create('copy','cal_event',dict(public_id=uid,tenant_id=owner,calendar_id=row('calendar_id'),
       organizer_member_id=row('organizer_member_id'),organizer_tenant_id=owner,split_from_id=row('id'),
       **field_set(lambda k:p('fields.'+k),time_names+' '+content_names+' state cancelled_at'))),
    read('created','cal_event',efields+' created_at',dict(tenant_id=owner,public_id=uid)),exists('created'),
    listed('people','cal_attendee','attendee_member_id attendee_tenant_id participation',dict(**epk,left_at=None),201),
    check('bounded',b('people.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED'),
    loop('copy_people',b('people.datas'),'event_clone_person',dict(person=i,event=b('created.data')),200,'record'),
    recorded('eventSplit',b('created.data.id'),row('calendar_id'),uid,1,subject=True)
],dict(event=b('created.data')))
exception_args=dict(event=any_object,occurrence=any_object,at=string)
exception_where=dict(tenant_id=owner,event_id=row('id'),original_key=occrow('original_key'))
fragment('event_detach',obj(dict(**exception_args,exception=any_object)),saved,[
    branch('cancelled',occrow('state',cmp('cancelled')),'cancelled_copy','active_copy'),
    *[call(name,'event_series_clone',dict(event=p('event'),at=p('at'),fields=dict(
           **field_set(occrow,time_names),**event_patch(lambda k,*args:p('exception.patch.'+k,*args),row),
           state=occrow('state'),cancelled_at=None if live else p('at'))),nextBlock='link_'+name)
      for name,live in [('active_copy',True),('cancelled_copy',False)]],
    *[call('link_'+name,'event_detach_link',dict(occurrence=p('occurrence'),exception=p('exception'),
          destination=b(name+'.result.event.id'),at=p('at')),nextBlock=None) for name in ['active_copy','cancelled_copy']]
],done)
fragment('event_detach_link',obj(dict(occurrence=any_object,exception=any_object,destination=ident,at=string)),saved,[
    random(),create('item','cal_occurrence',dict(public_id=uid,tenant_id=owner,event_id=p('destination'),
       materialized_at=p('at'),schedule_version='1',**field_set(occrow,time_names+' state snapshot_title original_key'))),
    update_where('link','cal_exception',dict(tenant_id=owner,id=p('exception.id'),detached_event_id=None),
       dict(detached_event_id=p('destination'),updated_at=p('at'))),one('link')
],done)
fragment('event_replace_old',obj(dict(**exception_args,keys=array(string),split=boolean)),saved,[
    read('exception','cal_exception','id patch detached_event_id',exception_where),
    branch('explicit',b('exception.data','not_null'),'detached','active'),
    branch('detached',b('exception.data.detached_event_id','not_null'),None,'matches'),
    branch('matches',p('keys',proc('array_filter',dict(const=occrow('original_key'))),'canonical_json',cmp('[]')),
          'detach','split'),
    branch('split',p('split'),'active',None),
    call('detach','event_detach',dict(**{k:p(k)for k in exception_args},exception=b('exception.data'))),
    branch('active',occrow('state',cmp('active')),'cancel',None),
    call('cancel','event_cancel_one',dict(occurrence=p('occurrence'),at=p('at')))
],done)
fragment('event_replace_moment',obj(dict(event=any_object,moment=any_object,source=any_object,at=string,room=nullable)),saved,[
    read('exception','cal_exception','id patch detached_event_id',dict(tenant_id=owner,event_id=p('source.id'),original_key=moment('local'))),
    read('old','cal_occurrence',ofields,dict(tenant_id=owner,event_id=p('source.id'),original_key=moment('local'))),
    branch('explicit',b('exception.data','not_null'),'split','existing'),
    branch('split',row('id',cmp(p('source.id'),'ne')),'copy',None),
    random('copy'),create('instance','cal_occurrence',dict(public_id=b('copy.value'),tenant_id=owner,event_id=row('id'),
       original_key=moment('local'),materialized_at=p('at'),schedule_version=row('schedule_version'),
       **field_set(lambda k:b('old.data.'+k),time_names+' snapshot_title'),state=b('exception.data.patch.state',optional('active')))),
    call('exception_copy','event_exception',dict(occurrence=dict(event_id=row('id'),original_key=moment('local')),
         patch=b('exception.data.patch'),at=p('at')),nextBlock='current'),
    read('existing','cal_occurrence','id',occ_default),
    branch('overwrite',b('existing.data','not_null'),'timed','insert'),
    call('insert','event_materialize',dict(event=p('event'),moment=p('moment'),at=p('at')),nextBlock='current'),
    branch('timed',row('time_kind',cmp('timed')),'time','day'),
    *[dict(update_where(name,'cal_occurrence',occ_default,dict(**fields,snapshot_title=row('title'),state='active',
          schedule_version=row('schedule_version'),updated_at=p('at'))),nextBlock='current')
        for name,fields in [('time',moment_fields),('day',day_fields)]],
    read('current','cal_occurrence',ofields,occ_default),exists('current'),
    branch('intended',p('room','not_null'),'live',None),
    branch('live',b('current.data.state',cmp('active')),'eligible',None),
    branch('eligible',b('current.data.time_kind',cmp('timed')),'reserve',None),
    call('reserve','booking_reserve',dict(event=p('event'),occurrence=b('current.data'),room=p('room'),at=p('at'),key=row('public_id')))
],done)
fragment('event_series_original',obj(dict(event=any_object,body=any_object)),obj(dict(row=any_object)),[
    branch('split',body('scope',cmp('following')),'anchor',None),
    read('anchor','cal_occurrence',ofields,dict(**epk,original_key=body('original_key'))),exists('anchor',stale)
],responses=dict(split_no=dict(row=p('event')),anchor_present=dict(row=b('anchor.data'))))
fragment('event_series_future',obj(dict(event=any_object,body=any_object)),obj(dict(items=array())),[
    branch('future',body('scope',cmp('following')),'tail','all'),
    dict(listed('tail','cal_occurrence',ofields,epk,201,'original_key','ASC',[compare_on('key','original_key','GE',body('original_key'))]),nextBlock='tail_ok'),
    listed('all','cal_occurrence',ofields,epk,201,'original_key'),
    check('all_ok',b('all.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED',nextBlock=None),
    check('tail_ok',b('tail.datas.length',cmp(200,'le')),'LIMIT_EXCEEDED')
],responses=dict(all_ok=dict(items=b('all.datas')),tail_ok=dict(items=b('tail.datas'))))
fragment('event_series_root',obj(dict(**edit_input,time=any_object,rule=any_object)),obj(dict(event=any_object)),[
    branch('future',body('scope',cmp('following')),'cutoff','root'),
    update_where('cutoff','cal_recurrence',epk,dict(cutoff_key=body('original_key'),updated_at=p('at'))),one('cutoff'),
    *event_mutation('changed',{}),
    call('new','event_series_clone',dict(event=p('event'),at=p('at'),fields=dict(
        **time_values(p),**event_patch(lambda k,*args:body('patch.'+k,*args),row),state='active',cancelled_at=None))),
    random('series'),dict(create('rule','cal_recurrence',dict(public_id=b('series.value'),tenant_id=owner,event_id=b('new.result.event.id'),
        **field_set(rule,rule_names))),nextBlock=None),
    *event_mutation('root',dict(**time_values(p),**event_patch(lambda k,*args:body('patch.'+k,*args),row),schedule_version=next_version)),
    update_where('rewrite','cal_recurrence',epk,dict(**field_set(rule,rule_names),updated_at=p('at'))),one('rewrite'),
    update_where('reset','cal_attendee',dict(**epk,left_at=None),dict(response='needs_action',responded_at=None,updated_at=p('at')),
       [compare_on('organizer','attendee_member_id','NEQ',row('organizer_member_id'))]),
    read('current','cal_event',efields,dict(tenant_id=owner,id=row('id'))),exists('current')
],responses=dict(rule=dict(event=b('new.result.event')),current_present=dict(event=b('current.data'))))
fragment('event_series_room',obj(dict(event=any_object,target=any_object,body=any_object)),obj(dict(room=nullable)),[
    read('existing','cal_room_request','id room_id',dict(**epk,stopped_at=None)),
    branch('specified',present('body.patch.room_id'),'choice','prior'),
    read('choice','cal_room',room_fields,dict(tenant_id=owner,public_id=body('patch.room_id'),enabled=True),'update'),
    exists('choice',invalid_room),branch('fresh',b('existing.data','not_null'),'same','uuid'),
    branch('same',row('id',cmp(p('target.id'))),'switch','uuid'),
    update_where('switch','cal_room_request',epk,dict(room_id=b('choice.data.id'))),one('switch',nextBlock=None),
    random(),dict(create('request','cal_room_request',dict(public_id=uid,tenant_id=owner,event_id=p('target.id'),room_id=b('choice.data.id'))),nextBlock=None),
    branch('prior',b('existing.data','not_null'),'old',None),
    read('old','cal_room',room_fields,dict(tenant_id=owner,id=b('existing.data.room_id')),'update'),exists('old',invalid_room),
    branch('copy',row('id',cmp(p('target.id'),'ne')),'new',None),
    random('new'),create('clone','cal_room_request',dict(public_id=b('new.value'),tenant_id=owner,event_id=p('target.id'),room_id=b('old.data.id')))
],responses=dict(request=dict(room=b('choice.data')),switch_one=dict(room=b('choice.data')),
    prior_no=dict(room=None),copy_no=dict(room=b('old.data')),clone=dict(room=b('old.data'))))
fragment('event_series_pattern',obj(dict(event=any_object,body=any_object,series=any_object)),obj(dict(rule=any_object)),[
    branch('fresh',present('body.patch.recurrence'),None,'pattern'),
    call('pattern','event_recurrence_view',dict(row=p('series'))),
    branch('split',body('scope',cmp('following')),'finite',None),
    branch('finite',p('series.occurrence_count','not_null'),'definition',None),
    call('definition','recurrence_definition',dict(event=p('event'),recurrence=p('series'))),
    call('tail','event_series_tail',dict(definition=b('definition.result.definition'),original_key=body('original_key'),
        pattern=b('pattern.result.fields.recurrence'),by=p('series.by_rule')))
],responses=dict(fresh_yes=dict(rule=body('patch.recurrence')),split_no=dict(rule=b('pattern.result.fields.recurrence')),
    finite_no=dict(rule=b('pattern.result.fields.recurrence')),tail=dict(rule=b('tail.result.rule'))))
fragment('event_series_tail',obj(dict(definition=any_object,original_key=key_type,pattern=any_object,by=any_object)),obj(dict(rule=any_object)),[
    call('locate','event_series',dict(page=p('definition',generate(1000)))),
    call('offset','event_series_remaining',dict(count=p('pattern.count'),positions=b('locate.result.items',
        proc('array_filter',dict(type='object',properties=dict(local=dict(const=p('original_key'))),required=['local']))))),
    merge('pattern',p('by'),dict(frequency=p('pattern.frequency'),interval=p('pattern.interval')),b('offset.result'))
],dict(rule=b('pattern.result')))
fragment('event_series_remaining',obj(dict(count=dict(type='integer'),positions=array())),any_object,[
    check('found',p('positions.length',cmp(1)),'LIMIT_EXCEEDED')
],dict(count=p('count',proc('integer_add',dict(template='-{{params.positions[0].ordinal}}',processors=[as_number])),proc('integer_add',1))))
fragment('event_series_change',obj(edit_input),reference,[
    read('series','cal_recurrence',rfields,epk),
    branch('repeat',b('series.data','not_null'),'scope','simple'),
    branch('scope',body('scope',cmp('following')),'base','time'),
    branch('time',present('body.patch.time'),'base','rule'),
    branch('rule',present('body.patch.recurrence'),'base','room'),
    branch('room',present('body.patch.room_id'),'base','simple'),
    call('simple','event_write_update',dict(event=p('event'),body=body('patch'),at=p('at')),nextBlock=None),
    call('base','event_series_original',dict(event=p('event'),body=p('body'))),
    call('time_value','event_time_view',dict(row=b('base.result.row'))),
    call('pattern','event_series_pattern',dict(event=p('event'),body=p('body'),series=b('series.data'))),
    call('schedule','event_schedule',dict(time=body('patch.time',optional(b('time_value.result.time'))),
        rule=b('pattern.result.rule'))),
    call('old','event_series_future',dict(event=p('event'),body=p('body'))),
    call('target','event_series_root',dict(event=p('event'),body=p('body'),at=p('at'),time=body('patch.time',optional(b('time_value.result.time'))),
        rule=b('schedule.result.rule'))),
    loop('replace',b('old.result.items'),'event_replace_old',dict(event=p('event'),occurrence=i,at=p('at'),
        split=body('scope',cmp('following')),keys=b('schedule.result.items',proc('array_map','/local'))),200,'rooms'),
    call('rooms','event_series_room',dict(event=p('event'),target=b('target.result.event'),body=p('body'))),
    loop('moments',b('schedule.result.items'),'event_replace_moment',dict(event=b('target.result.event'),source=p('event'),at=p('at'),
        room=b('rooms.result.room'),moment=i),200,'notify'),
    updates('change'),done_edit('changeApply')
],responses=dict(simple=select('simple',['id','version']),record=dict(id=b('target.result.event.public_id'),version=b('target.result.event.row_version',as_number))))

