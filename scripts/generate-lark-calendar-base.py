"""Shared Calendar session, narrowly scoped ACL checks, transactional receipts and changes."""
import json, os
from pathlib import Path
from messenger_dsl import DB,ROOT,ROOT_TX,F,UUID,ID,branch,call,check,clock,cond,eq,graph,leaf,node,obj,original,p,read,result,save,t,values

design=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
ops={x['operationId']:x for x in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if x['module']=='calendar'}
spec=json.loads((design/'calendar/tech-doc/api/openapi.json').read_text())['components']['schemas']
tenant=t('identity.tenantId')
member=t('identity.memberId')
boolean=dict(type='boolean')
num=dict(type='integer',minimum=1,maximum=2147483647)
number=p('integer_add',0)
nullable={**ID,'type':['string','null']}
any_object=dict(type='object')
missing='CALENDAR_UNAVAILABLE'
allowed=obj(dict(allowed=boolean))
arg=dict(calendar_id=UUID)
ref=t('params.calendar_id')
scope=dict(calendar_id=ref)
owner=t('subject.tenantId')
literal=lambda n:t('params.'+n)
public=t('blocks.uid.outputs.value')
uid=lambda:node('uid','randomId',dict(format='uuid'),['value'])
op=lambda operator,value,kind='strict':p('compare',dict(operator=operator,value=value,type=kind))
opt=lambda v:p('default_value',[v,'missing'])
stamp=t('blocks.clock.outputs.data.at')


def db(name,**options):
    return dict(datasource=DB,table='feishu_admin.'+name,**options)


def routine(name,fn,args,columns,limit=1):
    return node(name,'callDbFunction',dict(datasource=DB,functionName='feishu_admin.'+fn,mode='read',fields=columns.split(),
        args=args,limit=limit),['data' if limit==1 else 'datas'])


def insert(name,table,fields,key='public_id'):
    return node(name,'create',db(table,fields=fields,idField=key),['uuid'])


def checked(block,subject='owner',write=False,calendar_id=ref):
    block['inputs']['writeScope' if write else 'readScope']=dict(fragmentUuid='calendar__subject',params=dict(calendar_id=calendar_id,subject=subject))
    return block


# Same table columns, receipt contract and cryptographic cursor binding, distinct
# namespace, key and scope. Persist self-contained Calendar fragments in Git.
for name in ['session','request_begin','request_finish','cursor_encode','cursor_decode','cursor_open','cursor_seal',
             'command_offset','command_page_item','command_filter_hash','command_page']:
    source=original('tasks__'+name)
    data=json.loads(json.dumps(source).replace('tasks__','calendar__').replace('task_idempotency','cal_idempotency')
        .replace('tasks.cursor','calendar.cursor'))
    data['module']='calendar'
    if name=='command_page':
        block=next(b for b in data['blocks'] if b['uuid']=='slice')
        block['inputs']['items']['processors'][0]['param'][1]=200
        block['inputs']['maxItems']=200
        data['resultSchema']['properties']['items']['maxItems']=200
    save(F/(data['uuid']+'.json'),data)

record=dict(event_id=nullable,calendar_id=nullable,action=dict(type='string',maxLength=80),changes=any_object,id=UUID,version=num)
audit=original('audit__record_task_change')
audit['uuid']='audit__record_calendar_change'
audit['blocks'][1]['inputs']['fields']['object_type']='calendar'
save(F/(audit['uuid']+'.json'),audit)
for cross in [False,True]:
    prefix='calendar_subject_' if cross else 'calendar_'
    own=owner if cross else tenant
    data=dict(action=literal('action'),object_id=literal('id'),version=literal('version'))
    extra=dict(activity_id=UUID,**record)
    entry=dict(tenant_id=own,action=literal('action'),object_type='cal_activity',object_key=literal('activity_id'),
       outcome='success',request_id=t('traceId'),changes=dict(**data,actor_member_id=member,actor_tenant_id=tenant,details=literal('changes')))
    leaf('audit__'+prefix+'actor',extra,allowed,[branch('local',eq('identity.tenantId',own),'actor','peer'),
        dict(insert('actor','audit_event',dict(**entry,actor_member_id=member)),nextBlock=None),
        insert('peer','audit_event',entry)],dict(allowed=True))
    leaf('platformjobs__'+prefix+'event',extra,allowed,[
        insert('outbox','outbox_event',dict(tenant_id=own,event_type='calendar.changed',aggregate_type='cal_activity',
          aggregate_key=literal('activity_id'),payload=data),'event_key')],dict(allowed=True))
    args=dict(activity_id=public,**{k:literal(k) for k in record})
    leaf('calendar__record_'+('subject_' if cross else '')+'change',record,obj(dict(event_key=UUID)),[
        uid(),insert('activity','cal_activity',dict(public_id=public,tenant_id=own,event_id=literal('event_id'),
            calendar_id=ref,actor_tenant_id=tenant,actor_member_id=member,event_key=public,action=literal('action'),changes=literal('changes'))),
        call('audit','audit__'+prefix+'actor',**args),call('event','platformjobs__'+prefix+'event',**args)],dict(event_key=public))

columns='calendar_id public_id tenant_id tenant_public_id owner_member_id owner_public_id owner_status actor_owner grant_role internal_visibility archived'
facts=lambda:routine('facts','read_calendar_facts',[ref],columns)
fact='blocks.facts.outputs.data.'
known=check('known',t('blocks.facts.outputs.data','not_null'),missing)
leaf('calendar__subject',{**arg,'subject':dict(enum=['actor','owner'])},obj(dict(tenantId=ID,memberId=ID)),[
    facts(),dict(known),branch('target',eq('params.subject','owner'),None,None)],
    responses=dict(target_yes=dict(tenantId=t(fact+'tenant_id'),memberId=t(fact+'owner_member_id')),
                   target_no=dict(tenantId=tenant,memberId=member)))
leaf('calendar__cross',arg,allowed,[facts(),dict(known),branch('local',eq(fact+'tenant_id',tenant),None,'actor'),
    checked(call('actor','calendar__files_read_subject_policy'),'actor'),
    branch('policy',t('blocks.actor.outputs.result.allowed'),'owner',None),
    checked(call('owner','calendar__files_read_subject_policy'))],
    responses=dict(local_yes=dict(allowed=True),policy_no=dict(allowed=False),owner=dict(allowed=t('blocks.owner.outputs.result.allowed'))))

role=dict(enum=['owner','manager','editor','reader','free_busy','none'])
rights=obj(dict(role=role,can_read=boolean,can_edit=boolean))
rights_value=lambda value:dict(role=value,can_edit=value in ('owner','manager','editor'),can_read=value!='none')
leaf('calendar__authority',arg,rights,[
    facts(),branch('known',t('blocks.facts.outputs.data','not_null'),'active',None),
    branch('active',eq(fact+'owner_status','active'),'cross',None),call('cross','calendar__cross',**scope),
    branch('policy',t('blocks.cross.outputs.result.allowed'),'own',None),
    branch('own',eq(fact+'actor_owner','1'),None,'manager'),
    branch('manager',eq(fact+'grant_role','manager'),None,'editor'),
    branch('editor',eq(fact+'grant_role','editor'),None,'reader'),
    branch('reader',eq(fact+'grant_role','reader'),None,'local'),
    branch('local',eq(fact+'tenant_id',tenant),'default_read','busy'),
    branch('default_read',eq(fact+'internal_visibility','reader'),None,'default_busy'),
    branch('default_busy',eq(fact+'internal_visibility','free_busy'),None,'busy'),
    branch('busy',eq(fact+'grant_role','free_busy'),None,None)],
    responses={**{k:rights_value('none') for k in ['known_no','active_no','policy_no','busy_no']},
        'own_yes':rights_value('owner'),'manager_yes':rights_value('manager'),'editor_yes':rights_value('editor'),
        'reader_yes':rights_value('reader'),'default_read_yes':rights_value('reader'),
        'default_busy_yes':rights_value('free_busy'),'busy_yes':rights_value('free_busy')})

leaf('calendar__visibility',arg,obj(dict(can_read=boolean,can_edit=boolean)),[
    facts(),branch('known',t('blocks.facts.outputs.data','not_null'),'live',None),
    branch('live',eq(fact+'archived','0'),'rights',None),call('rights','calendar__authority',**scope)],
    responses=dict(known_no=dict(can_read=False,can_edit=False),live_no=dict(can_read=False,can_edit=False),rights=values('rights',['can_read','can_edit'])))
calendar_fields='id public_id tenant_id owner_member_id kind name description color timezone internal_visibility external_visibility archived_at row_version acl_version'
leaf('calendar__locked_row',arg,obj(dict(calendar=any_object)),[
    read('row','cal_calendar',calendar_fields,[cond('tenant_id',owner),cond('owner_member_id',t('subject.memberId')),cond('public_id',ref)],'update'),
    check('found',t('blocks.row.outputs.data','not_null'),missing)],dict(calendar=t('blocks.row.outputs.data')))
access=dict(tenant_id=ID,id=ID,row_version=ID,acl_version=ID,can_edit=boolean,role=role,calendar=any_object,facts=any_object)
row='blocks.row.outputs.result.calendar.'
leaf('calendar__access_state',arg,obj(access),[
    facts(),dict(known),checked(call('row','calendar__locked_row',**scope),write=True),call('rights','calendar__authority',**scope),
    check('granted',t('blocks.rights.outputs.result.can_read'),missing)],
    dict(**{k:t(row+k) for k in ['tenant_id','id','row_version','acl_version']},calendar=t('blocks.row.outputs.result.calendar'),
         facts=t('blocks.facts.outputs.data'),**values('rights',['can_edit','role'])))
leaf('calendar__access',arg,obj(access),[
    call('state','calendar__access_state',**scope),check('live',eq('blocks.state.outputs.result.calendar.archived_at',None),missing)],
    values('state',access))


# Calendar collaboration uses the same trusted Contacts identity pair, but
# evaluates Calendar's own policy for each side before writing.
for name,target in [('task_assignee_subject','recipient'),('task_caller_scope','caller')]:
    data=original('tasks__'+name)
    data.update(module='calendar',uuid='calendar__'+target)
    save(F/(data['uuid']+'.json'),data)


def eligibility(name,remote=False,identity=t('params.identity')):
    block=call(name,'calendar__files_read_subject_policy')
    block['inputs']['readScope']=dict(fragmentUuid='calendar__recipient' if remote else 'calendar__caller',
                                    params=dict(target=identity) if remote else {})
    return block


who=obj(dict(tenant_id=ID,member_id=ID))
leaf('calendar__participant',dict(identity=spec['Identity']),who,[
    call('target','contacts__target_candidate',target=literal('identity')),
    branch('local',eq('blocks.target.outputs.result.tenant_id',tenant),None,'sender'),
    eligibility('sender'),check('allow',t('blocks.sender.outputs.result.allowed'),'EXTERNAL_DISABLED'),
    eligibility('recipient',True),check('receive',t('blocks.recipient.outputs.result.allowed'),'EXTERNAL_DISABLED')],
    responses={k:values('target',who['properties']) for k in ['local_yes','receive']})

party={k:ID for k in ['tenant_id','event_id','calendar_id','organizer_member_id','attendee_tenant_id','attendee_member_id']}
target={k:literal(k) for k in ['tenant_id','event_id','attendee_tenant_id','attendee_member_id']}
same=[cond(k,v) for k,v in target.items()]
leaf('calendar__invite',dict(**party,participation=dict(enum=['required','optional'])),obj(dict(added=boolean)),[
    branch('organizer',eq('params.organizer_member_id',literal('attendee_member_id')),None,'member'),
    read('member','cal_attendee','id left_at row_version',same,'update'),
    branch('known',t('blocks.member.outputs.data','not_null'),'absent','uid'),
    branch('absent',t('blocks.member.outputs.data.left_at','not_null'),'clock',None),
    clock(),node('restore','update',db('cal_attendee',conditions=same+[cond('row_version',t('blocks.member.outputs.data.row_version'))],
      fields=dict(participation=literal('participation'),response='needs_action',left_at=None,responded_at=None,updated_at=stamp),
      increments=dict(row_version='1')),['affected']),
    dict(check('restored',eq('blocks.restore.outputs.affected',1),'VERSION_CONFLICT'),nextBlock='event'),
    uid(),insert('add','cal_attendee',dict(**target,public_id=public,participation=literal('participation'),response='needs_action')),
    node('event','randomId',dict(format='uuid'),['value']),
    insert('notification','cal_notification',dict(public_id=t('blocks.event.outputs.value'),tenant_id=literal('tenant_id'),
       recipient_tenant_id=literal('attendee_tenant_id'),recipient_member_id=literal('attendee_member_id'),
       event_key=t('blocks.event.outputs.value'),kind='invitation',event_id=literal('event_id'),calendar_id=ref))],
    responses=dict(organizer_yes=dict(added=False),absent_no=dict(added=False),notification=dict(added=True)))


def expand(s):
    if isinstance(s,list):return [expand(x)for x in s]
    if not isinstance(s,dict):return s
    if '$ref' in s:return expand(spec[s['$ref'].split('/')[-1]])
    if s.get('nullable') is True:return dict(anyOf=[expand({k:v for k,v in s.items() if k!='nullable'}),dict(type='null')])
    return {k:expand(v) for k,v in s.items() if k not in ('example','default') and (k!='description' or isinstance(v,dict))}


def schema(key):
    return expand(spec[key])


def body(name,**other):
    shape=schema(name+'Request')
    shape['properties'].update(other)
    shape.setdefault('required',[]).extend(other)
    return shape


def endpoint(name,request,reply,nodes,response=None,*,responses=None,cas=False,defaults=None):
    row=ops[name]
    stem=Path(row['targetAssetFile']).stem
    slug=stem.removeprefix('calendar_')
    target='calendar__'+slug
    write=row['target']['method']=='POST'
    headers={'Idempotency-Key':dict(type='string',minLength=1,maxLength=128)} if write else {}
    config=dict(command=request)
    params=dict(command=t('request.body' if write else 'request.query'))
    if write:
        config.update(key=headers['Idempotency-Key'])
        params.update(key=t('request.header["Idempotency-Key"]'))
    if cas:
        headers['If-Match']=config['if_match']=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')
        params['if_match']=t('request.header["If-Match"]')
    fields=[]
    for k in request['properties']:
        procs=[opt(defaults[k])] if defaults and k in defaults else []
        if not write and k=='limit':procs.append(number)
        if k=='name':procs.append('trim')
        fields.append(dict(key=k,processors=procs) if procs else dict(key=k))
    outer=obj(dict(header=obj(headers),query=obj({}) if write else request,body=request if write else obj({})))
    output=schema(reply)
    api=dict(schemaVersion=2,module='calendar',uuid=row['reservedDslUuid'],alias=name,method=row['target']['method'],
       request=dict(header=list(headers),query=[] if write else fields,body=fields if write else []),
       inputSchema=outer,resultSchema=output,blocks=graph([call('command',target,**params)]),response=result('command'))
    save(ROOT/'apis'/(stem+'.json'),api)
    for suffix,s in [('request',outer),('response',output)]:
        save(ROOT/'contracts/calendar'/(slug+'.'+suffix+'.json'),s)
    leaf(target,config,output,nodes,response,responses=responses,tx=ROOT_TX)


def loop(name,items,fn,params,after,limit=1000):
    return dict(uuid=name,type='controller',functionName='for_each_controller',inputs=dict(items=items,maxItems=limit,
        fragmentUuid='calendar__'+fn,params=params),nodes=[dict(uuid=name+'_done',value='done',nextBlock=after)])


def session():
    return call('session','calendar__session')


def admin(permission='calendar.policy.manage'):
    return [check('mfa',eq('identity.authLevel','admin_mfa'),'MFA_REQUIRED'),
        call('admin','organization__require_global_permission',permission=permission)]


def start(lock=True):
    return ([call('tenant','organization__lock_tenant_exclusive',tenant_id=tenant)]if lock else [])+[session()]


def receipt(operation,target=member,tenant_id=tenant):
    return call('receipt','calendar__request_begin',operation=operation,target_key=target,tenant_id=tenant_id,
            key=literal('key'),request_hash=signature)


def finish(id,version):
    return call('finish','calendar__request_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=signature,
        result=dict(id=id,version=version))


def record(action,id,version,calendar_id,changes,event_id=None,subject=False):
    return call('record','calendar__record_subject_change' if subject else 'calendar__record_change',
        id=id,version=version,event_id=event_id,calendar_id=calendar_id,action='calendar.'+action,changes=changes)


def update(name,table,fields,conditions):
    return node(name,'update',db(table,fields=dict(**fields,updated_at=stamp),conditions=conditions,increments=dict(row_version='1')),['affected'])


def changed(name):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),'VERSION_CONFLICT')


def precondition(path):
    return check('version',eq('params.if_match',{'template':'"{{'+path+'}}"'}),'VERSION_CONFLICT')


def changed_event(action,id,version):
    return [call('audit','audit__record_calendar_change',id=id,action='calendar.'+action,changes=dict(version=version)),
            call('outbox','platformjobs__emit_management',event='calendar.'+action,kind='cal_'+action.split('.')[0],id=id,payload=dict(version=version))]


def must_zone(path):
    return check('zone',t(path,'timezone_check','not_null'),'VALIDATION')


signature=t('params','canonical_json',p('digest','hex'))
replay=t('blocks.receipt.outputs.result.replayed')
prior='blocks.receipt.outputs.result.result.'
prior_ref=dict(id=t(prior+'id'),version=t(prior+'version'),replayed=True)
cmd='params.command.'
arg_id=t(cmd+'calendar_id')
saved='blocks.saved.outputs.data.'
new_id=t(saved+'public_id')
new_version=t(saved+'row_version',number)
identity=dict(tenant_id=t('identity.tenantPublicId'),member_id=t('identity.memberPublicId'))
where=[cond('tenant_id',tenant)]
personal=dict(tenant_id=tenant,viewer_tenant_id=tenant,viewer_member_id=member)
person=[cond(k,v) for k,v in personal.items()]
primary=[*where,cond('kind','primary'),cond('owner_member_id',member)]
policy=schema('Policy')
prefs=schema('Preferences')
pref_keys=list(prefs['properties'])
pref_keys.remove('version')
pref_default=dict(default_view='week',week_start='sun',timezone='Asia/Singapore',secondary_zones=[],default_minutes=30,
    working_hours=[dict(weekday=i,start='09:00',end='18:00') for i in range(1,6)],reminders=[dict(kind='before',minutes=5)],
    show_declined=False,notifications_enabled=True,reminders_enabled=True,version=0)
pref_body=body('preferenceUpdate')
pref_body['properties']['secondary_zones']['uniqueItems']=True
pref_body['properties']['reminders'].update(uniqueItems=True,items={**pref_body['properties']['reminders']['items'],
    'oneOf':[dict(properties=dict(kind=dict(const='before')),required=['minutes'],maxProperties=2),
             dict(properties=dict(kind=dict(const='all_day')),required=['day_offset','hour'],maxProperties=3)]})
hours=pref_body['properties']['working_hours']['items']
for k in ['start','end']:hours['properties'][k]['pattern']=r'^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'
leaf('calendar__zone',dict(zone=dict(type='string'),primary=dict(type='string')),allowed,[
    must_zone('params.zone'),check('distinct',t('params.zone',op('ne',literal('primary'))),'VALIDATION')],dict(allowed=True),tx=None)
leaf('calendar__work_period',dict(period=hours),allowed,[check('order',t('params.period.start',op('lt',literal('period.end'))),'VALIDATION')],
    dict(allowed=True),tx=None)
pref_columns='public_id row_version '+' '.join(pref_keys)
leaf('calendar__preferences',{},prefs,[
    read('row','cal_preference',pref_columns,person,'share'),branch('present',t('blocks.row.outputs.data','not_null'),None,None)],
    responses=dict(present_no=pref_default,present_yes=dict(version=t('blocks.row.outputs.data.row_version',number),
        **{k:t('blocks.row.outputs.data.'+k,*(['boolean_value'] if k in ['show_declined','notifications_enabled','reminders_enabled'] else
            [number] if k=='default_minutes' else [])) for k in pref_keys})))
endpoint('preferenceGet',obj({}),'Preferences',[session(),call('current','calendar__preferences')],result('current'))
fields={k:literal('command.'+k) for k in pref_keys}
endpoint('preferenceUpdate',pref_body,'Preferences',[
    *start(),must_zone(cmd+'timezone'),
    loop('secondary',t(cmd+'secondary_zones'),'zone',dict(zone=t('iteration.item'),primary=t(cmd+'timezone')),'hours',2),
    loop('hours',t(cmd+'working_hours'),'work_period',dict(period=t('iteration.item')),'receipt',21),
    receipt('preferenceUpdate'),branch('replay',replay,None,'clock'),clock(),uid(),
    read('before','cal_preference','public_id row_version',person,'update'),
    branch('exists',t('blocks.before.outputs.data','not_null'),'update','insert'),
    dict(insert('insert','cal_preference',dict(**personal,**fields,public_id=public)),nextBlock='reminders'),
    update('update','cal_preference',fields,[*person,cond('row_version',t('blocks.before.outputs.data.row_version'))]),changed('update'),
    branch('reminders',t(cmd+'reminders_enabled'),'saved','cancel'),
    update('cancel','cal_reminder',dict(state='cancelled'),[cond('recipient_tenant_id',tenant),cond('recipient_member_id',member),cond('state','pending')]),
    read('saved','cal_preference','public_id row_version',person,'update'),*changed_event('preference.update',new_id,new_version),
    finish(new_id,new_version)],responses=dict(replay_yes=dict(**fields,version=t(prior+'version')),finish=dict(**fields,version=new_version)))

leaf('calendar__policy',{},policy,[read('row','cal_policy','external_allowed row_version',where,'share'),
    branch('known',t('blocks.row.outputs.data','not_null'),None,None)],
    responses=dict(known_yes=dict(version=t('blocks.row.outputs.data.row_version',number),
        external_allowed=t('blocks.row.outputs.data.external_allowed','boolean_value')),known_no=dict(version=1,external_allowed=True)))
endpoint('policyGet',obj({}),'Policy',[session(),*admin(),call('current','calendar__policy')],result('current'))
endpoint('policyUpdate',body('policyUpdate'),'Policy',[
    *start(),*admin(),receipt('policyUpdate',tenant),branch('replay',replay,None,'clock'),clock(),uid(),
    node('ensure','upsert',db('cal_policy',idField='public_id',conflictAction='doNothing',conflictFields=['tenant_id'],
        fields=dict(tenant_id=tenant,public_id=public,external_allowed=True)),['uuid']),
    read('before','cal_policy','row_version',where,'update'),precondition('blocks.before.outputs.data.row_version'),
    update('update','cal_policy',dict(external_allowed=t(cmd+'external_allowed')),[*where,cond('row_version',t('blocks.before.outputs.data.row_version'))]),changed('update'),
    read('saved','cal_policy','public_id row_version',where,'update'),*changed_event('policy.update',new_id,new_version),finish(new_id,new_version)],
    responses={k:dict(version=v,external_allowed=t(cmd+'external_allowed'))for k,v in [('replay_yes',t(prior+'version')),('finish',new_version)]},cas=True)

flags=obj(dict(can_manage_policy=boolean,can_manage_resources=boolean))
leaf('calendar__manage_flags',{},flags,[branch('mfa',eq('identity.authLevel','admin_mfa'),'role',None),
   call('role','organization__admin_eligibility',member_id=member),branch('live',t('blocks.role.outputs.result.active'),'policy',None),
   call('policy','organization__permission_global',permission='calendar.policy.manage'),
   call('resources','organization__permission_global',permission='calendar.resources.manage')],
   responses={**{k:dict(can_manage_policy=False,can_manage_resources=False)for k in ['mfa_no','live_no']},
      'resources':dict(can_manage_policy=t('blocks.policy.outputs.result.allowed'),can_manage_resources=t('blocks.resources.outputs.result.allowed'))})
base_context=dict(identity=identity,policy=result('policy'),**values('flags',flags['properties']),
    service_adapter_ready=t('now',p('env_value','larkCalendarCardMember'),op('ne','')))
leaf('calendar__context',{},obj(dict(value=schema('Context'))),[
    call('policy','calendar__policy'),call('flags','calendar__manage_flags'),
    read('primary','cal_calendar','public_id',primary,'share'),branch('found',t('blocks.primary.outputs.data','not_null'),None,None)],
    responses=dict(found_no=dict(value=base_context),found_yes=dict(value=dict(**base_context,primary_calendar_id=t('blocks.primary.outputs.data.public_id')))))
endpoint('contextGet',obj({}),'Context',[session(),call('current','calendar__context')],t('blocks.current.outputs.result.value'))
ownership=dict(tenant_id=tenant,owner_tenant_id=tenant,owner_member_id=member)
endpoint('contextEnsure',obj({}),'Context',[
    *start(),receipt('contextEnsure'),branch('replay',replay,'current','existing'),
    read('existing','cal_calendar','id',primary,'update'),branch('configured',t('blocks.existing.outputs.data','not_null'),'saved','uid'),
    uid(),call('prefs','calendar__preferences'),
    insert('new','cal_calendar',dict(**ownership,public_id=public,kind='primary',name='我的日历',internal_visibility='free_busy',
        external_visibility='none',timezone=t('blocks.prefs.outputs.result.timezone'))),
    read('new_row','cal_calendar','id',primary,'update'),
    record('primary.create',public,1,t('blocks.new_row.outputs.data.id'),dict(kind='primary')),
    read('saved','cal_calendar','public_id row_version',primary,'update'),finish(new_id,new_version),
    call('current','calendar__context')],t('blocks.current.outputs.result.value'))


# Both references are mandatory keys, individually nullable. The database
# constraint requires at least one of them on each activity.
for fn in ('calendar__record_change','calendar__record_subject_change','audit__calendar_actor','audit__calendar_subject_actor',
           'platformjobs__calendar_event','platformjobs__calendar_subject_event'):
    data=original(fn)
    data['params']=[dict(key=k) if k in ('event_id','calendar_id') else k for k in data['params']]
    save(F/(fn+'.json'),data)


def modify(name,table,conditions,fields,acl=True):
    return node(name,'update',db(table,fields={**fields,'updated_at':stamp},conditions=conditions,
        increments={'row_version':'1',**({'acl_version':'1'} if acl else {})}),['affected'])


def manager(path='blocks.access.outputs.result.role'):
    return t(path,p('compare',dict(operator='eq',type='strict',value='manager')))


def can_manage(path='blocks.access.outputs.result.role'):
    return [branch('owner',eq(path,'owner'),'receipt','manager'),check('manager',manager(path),'FORBIDDEN')]


def cal_access(identifier=arg_id):
    return call('access','calendar__access',calendar_id=identifier)


cal=schema('Calendar')
capabilities=schema('Capabilities')
auth='blocks.access.outputs.result.'
def rights_set(details,edit,manage):
    return dict(can_read_details=details,can_invite=edit,can_edit=edit,can_cancel=edit,can_share=manage,
                can_manage=manage,can_view_attendees=details)


leaf('calendar__capabilities',dict(role=role),capabilities,[
    branch('owner',eq('params.role','owner'),None,'manager'),branch('manager',eq('params.role','manager'),None,'editor'),
    branch('editor',eq('params.role','editor'),None,'reader'),branch('reader',eq('params.role','reader'),None,None)],
    responses=dict(owner_yes=rights_set(True,True,True),manager_yes=rights_set(True,True,True),editor_yes=rights_set(True,True,False),
        reader_yes=rights_set(True,False,False),reader_no=rights_set(False,False,False)),tx=None)
leaf('calendar__project',arg,cal,[
    cal_access(ref),call('capabilities','calendar__capabilities',role=t(auth+'role'))],
    dict(id=ref,owner=dict(tenant_id=t(auth+'facts.tenant_public_id'),member_id=t(auth+'facts.owner_public_id')),
        archived=False,version=t(auth+'row_version',number),acl_version=t(auth+'acl_version',number),
        capabilities=result('capabilities'),**{k:t(auth+'calendar.'+k)for k in ['name','kind','description','timezone','color','internal_visibility','external_visibility']}))


def calendar_body(name,**more):
    request=body(name,**more)
    request['properties']['name'].update(minLength=1,pattern=r'\S')
    request['properties']['color']['pattern']='^#[0-9a-fA-F]{6}$'
    return request


endpoint('calendarCreate',calendar_body('calendarCreate'),'Calendar',[
    *start(),must_zone(cmd+'timezone'),receipt('calendarCreate'),branch('replay',replay,'original','uid'),
    dict(call('original','calendar__project',calendar_id=t(prior+'id')),nextBlock=None),
    uid(),insert('create','cal_calendar',dict(**ownership,kind='shared',public_id=public,name=t(cmd+'name'),timezone=t(cmd+'timezone'),
        description=t(cmd+'description',opt('')),color=t(cmd+'color',opt('#4e6fe8')),internal_visibility=t(cmd+'internal_visibility',opt('none')),
        external_visibility='none')),
    read('saved','cal_calendar','id public_id',where+[cond('public_id',public)],'update'),
    record('create',public,1,t(saved+'id'),dict(kind='shared')),finish(public,1),
    call('current','calendar__project',calendar_id=public)],responses=dict(original=result('original'),current=result('current')))

query_fields=dict(limit=dict(type='integer',minimum=1,maximum=200),cursor=dict(type='string',maxLength=2048))
page_defaults=dict(limit=50,cursor='')
card=obj(dict(value=dict(anyOf=[dict(type='null'),any_object])))
omitted=dict(value=None)
leaf('calendar__discovery_item',dict(candidate=any_object,search=dict(type='string',maxLength=100),mine=boolean),card,[
    branch('mine',literal('mine'),'member','visible'),
    branch('member',eq('params.candidate.granted','1'),'visible','subscriber'),
    branch('subscriber',eq('params.candidate.subscribed','1'),'visible','owner'),
    routine('owner','read_calendar_facts',[literal('candidate.public_id')],columns),
    branch('found',t('blocks.owner.outputs.data','not_null'),'owned',None),
    branch('owned',eq('blocks.owner.outputs.data.actor_owner','1'),'visible',None),
    call('visible','calendar__visibility',calendar_id=literal('candidate.public_id')),
    branch('live',t('blocks.visible.outputs.result.can_read'),'project',None),
    call('project','calendar__project',calendar_id=literal('candidate.public_id')),
    branch('search',eq('params.search',''),None,'matches'),
    branch('matches',t('blocks.project.outputs.result.name',p('text_match',dict(mode='contains',query=literal('search')))),None,None)],
    responses={**{k:omitted for k in ['found_no','owned_no','live_no','matches_no']},
        **{k:dict(value=dict(value=result('project'))) for k in ['search_yes','matches_yes']}})
data=original('calendar__discovery_item')
data['params']=[dict(key=k) if k=='search' else k for k in data['params']]
save(F/'calendar__discovery_item.json',data)


def selected(name):
    return t('blocks.'+name+'.outputs.results',p('array_map','/value'),p('array_filter',dict(type='object')))


def paging(name,items,filters):
    return call('page','calendar__command_page',scope=name,items=items,filters=filters,cursor=t(cmd+'cursor'))


for name,mine in [('calendarList',True),('calendarDiscover',False)]:
    extra={} if mine else dict(search=dict(type='string',maxLength=100))
    search='' if mine else t(cmd+'search')
    flds='calendar_id public_id tenant_id subscribed granted'
    endpoint(name,obj(dict(**query_fields,**extra)),'CalendarPage',[
        session(),routine('candidates','read_visible_calendars_after',['0'],flds,1000),
        branch('full',eq('blocks.candidates.outputs.datas.length',1000),'extra','pick'),
        routine('extra','read_visible_calendars_after',[t('blocks.candidates.outputs.datas[999].calendar_id')],flds,1000),
        check('budget',eq('blocks.extra.outputs.datas.length',0),'VALIDATION'),
        loop('pick',t('blocks.candidates.outputs.datas'),'discovery_item',dict(candidate=t('iteration.item'),mine=mine,search=search),'page'),
        paging(name,selected('pick'),dict(limit=t(cmd+'limit'),search=search))],result('page'),
        defaults=dict(**page_defaults,**({} if mine else dict(search=''))))

edit=calendar_body('calendarUpdate',**arg)
edit.update(minProperties=2)
def owned_match():
    return [cond('id',literal('access.id')),cond('tenant_id',owner),cond('owner_member_id',t('subject.memberId')),
            cond('row_version',literal('access.row_version'))]


def edit_fields():
    return {k:t(cmd+k,opt(literal('access.calendar.'+k)))for k in ['name','color','timezone','description','internal_visibility']}


receipt_shape=obj(dict(id=UUID,version=num))
version_after=t('params.access.row_version',p('integer_add',1))
leaf('calendar__update_owned',dict(command=edit,access=obj(access)),receipt_shape,[
    clock(),branch('same',t(cmd+'internal_visibility',opt(literal('access.calendar.internal_visibility')),op('eq',literal('access.calendar.internal_visibility'))),'regular','acl'),
    modify('acl','cal_calendar',owned_match(),edit_fields()),dict(changed('acl'),nextBlock='record'),
    modify('regular','cal_calendar',owned_match(),edit_fields(),False),changed('regular'),
    record('update',t(cmd+'calendar_id'),version_after,literal('access.id'),dict(version=version_after),subject=True)],
    dict(id=t(cmd+'calendar_id'),version=version_after))
endpoint('calendarUpdate',edit,'Calendar',[
    *start(),cal_access(),branch('zone_change',t(cmd+'timezone',opt(None),'not_null'),'zone','owner'),
    must_zone(cmd+'timezone'),*can_manage(),receipt('calendarUpdate',arg_id,t(auth+'tenant_id')),
    branch('replay',replay,'project','version'),precondition(auth+'row_version'),
    checked(call('write','calendar__update_owned',command=literal('command'),access=result('access')),write=True,calendar_id=arg_id),
    finish(arg_id,t('blocks.write.outputs.result.version')),call('project','calendar__project',calendar_id=arg_id)],result('project'),cas=True)


# The grant list is projected in a security-definer routine. Never paginate
# unfiltered subjects and never expose an internal member or calendar id.
grant=schema('Grant')
grantcols='grant_id public_id subject_tenant_public_id subject_member_public_id role row_version'
def grant_value(prefix,calendar):
    return dict(id=t(prefix+'public_id'),calendar_id=calendar,subject=dict(tenant_id=t(prefix+'subject_tenant_public_id'),
        member_id=t(prefix+'subject_member_public_id')),role=t(prefix+'role'),version=t(prefix+'row_version',number))

leaf('calendar__grant_item',dict(**arg,item=any_object),obj(dict(value=grant)),[check('visible',t('params.item.public_id','not_null'),missing)],
    dict(value=grant_value('params.item.',ref)))
endpoint('grantList',obj(dict(**arg,**query_fields)),'GrantPage',[
    session(),cal_access(),routine('grants','read_calendar_visible_grants',[arg_id],grantcols,1000),
    check('budget',t('blocks.grants.outputs.datas.length',op('lt',1000)),'VALIDATION'),
    loop('items',t('blocks.grants.outputs.datas'),'grant_item',dict(calendar_id=arg_id,item=t('iteration.item')),'page'),
    paging('grantList',t('blocks.items.outputs.results'),dict(calendar_id=arg_id,acl=t(auth+'acl_version'),limit=t(cmd+'limit')))],
    result('page'),defaults=page_defaults)

def grant_match(path):
    return [cond('id',t(path+'id')),cond('tenant_id',owner),cond('calendar_id',literal('access.id')),cond('row_version',t(path+'row_version'))]

def assign_nodes(to_tenant,to_member,to_role,after):
    target=dict(tenant_id=owner,calendar_id=literal('access.id'),subject_tenant_id=to_tenant,subject_member_id=to_member)
    fields=dict(role=to_role,grantor_member_id=member,grantor_tenant_id=tenant)
    return [read('prior','cal_grant','id row_version',[cond(k,v) for k,v in target.items()],'update'),
       branch('found',t('blocks.prior.outputs.data','not_null'),'replace','uid'),uid(),
       dict(insert('grant','cal_grant',dict(**target,**fields,public_id=public)),nextBlock=after),
       update('replace','cal_grant',dict(**fields,revoked_at=None),grant_match('blocks.prior.outputs.data.')),changed('replace')]

gr=body('grantUpsert',**arg)
who_args=dict(access=obj(access),participant=who)
recipient_t=literal('participant.tenant_id')
recipient_m=literal('participant.member_id')
own_cal=literal('access.id')
grant_cond=[cond('tenant_id',owner),cond('calendar_id',own_cal),cond('subject_tenant_id',recipient_t),cond('subject_member_id',recipient_m)]
leaf('calendar__grant_owned',dict(**who_args,command=gr),grant,[
    clock(),check('different',t('params.participant.member_id',op('ne',t('subject.memberId'))),'FORBIDDEN'),
    *assign_nodes(recipient_t,recipient_m,t(cmd+'role'),'bump'),
    modify('bump','cal_calendar',owned_match(),{}),changed('bump'),
    read('saved','cal_grant','public_id role row_version',grant_cond),
    record('grant.upsert',new_id,new_version,own_cal,dict(role=t(cmd+'role'),calendar_version=version_after),subject=True)],
    dict(id=new_id,version=new_version,subject=t(cmd+'subject'),calendar_id=arg_id,role=t(saved+'role')))
grant_target_fields='calendar_public_id grant_id public_id subject_tenant_id subject_member_id role row_version'
endpoint('grantUpsert',gr,'Grant',[
    *start(),cal_access(),*can_manage(),receipt('grantUpsert',arg_id,t(auth+'tenant_id')),
    branch('replay',replay,'existing','version'),
    routine('existing','read_calendar_grant_target',[t(prior+'id')],grant_target_fields),
    check('present',t('blocks.existing.outputs.data','not_null'),'FORBIDDEN'),
    dict(check('unchanged',t('blocks.existing.outputs.data.row_version',number,op('eq',t(prior+'version'))),'VERSION_CONFLICT'),nextBlock=None),
    precondition(auth+'row_version'),branch('editor',eq(cmd+'role','editor'),'confirm','privileged'),
    branch('privileged',eq(cmd+'role','manager'),'confirm','participant'),
    check('confirm',t(cmd+'confirm_private_access',opt(False)),'VALIDATION'),
    call('participant','calendar__participant',identity=t(cmd+'subject')),
    checked(call('write','calendar__grant_owned',command=literal('command'),access=result('access'),participant=result('participant')),
        write=True,calendar_id=arg_id),finish(t('blocks.write.outputs.result.id'),t('blocks.write.outputs.result.version'))],
    responses=dict(unchanged=dict(id=t(prior+'id'),version=t(prior+'version'),role=t(cmd+'role'),calendar_id=arg_id,subject=t(cmd+'subject')),
        finish=values('write',grant['properties'])),cas=True)

revoked_version=t('params.target.row_version',p('integer_add',1))
leaf('calendar__revoke_owned',dict(access=obj(access),target=any_object),receipt_shape,[
    clock(),update('revoke','cal_grant',dict(revoked_at=stamp),[cond('id',literal('target.grant_id')),cond('tenant_id',owner),
         cond('calendar_id',own_cal),cond('row_version',literal('target.row_version')),cond('revoked_at',None,'ISNULL')]),changed('revoke'),
    modify('bump','cal_calendar',owned_match(),{}),changed('bump'),
    record('grant.revoke',literal('target.public_id'),revoked_version,own_cal,dict(calendar_version=version_after),subject=True)],
    dict(id=literal('target.public_id'),version=revoked_version))

grant_id=t(cmd+'grant_id')
parent_id=t('blocks.target.outputs.data.calendar_public_id')
written=t('blocks.write.outputs.result.version')
endpoint('grantRevoke',obj(dict(grant_id=UUID)),'Mutation',[
    *start(),routine('target','read_calendar_grant_target',[grant_id],grant_target_fields),
    check('known',t('blocks.target.outputs.data','not_null'),'FORBIDDEN'),cal_access(parent_id),*can_manage(),
    receipt('grantRevoke',grant_id,t(auth+'tenant_id')),branch('replay',replay,None,'version'),precondition('blocks.target.outputs.data.row_version'),
    checked(call('write','calendar__revoke_owned',access=result('access'),target=t('blocks.target.outputs.data')),write=True,calendar_id=parent_id),
    finish(grant_id,written)],responses=dict(replay_yes=prior_ref,finish=dict(id=grant_id,version=written,replayed=False)),cas=True)

leaf('calendar__transfer_owned',who_args,receipt_shape,[
    clock(),*assign_nodes(owner,member,'manager','clear'),
    update('clear','cal_grant',dict(revoked_at=stamp),grant_cond+[cond('revoked_at',None,'ISNULL')]),
    modify('transfer','cal_calendar',owned_match(),dict(owner_member_id=recipient_m)),changed('transfer'),
    record('owner.transfer',literal('access.calendar.public_id'),version_after,own_cal,dict(version=version_after),subject=True)],
    dict(id=literal('access.calendar.public_id'),version=version_after))
endpoint('ownerTransfer',body('ownerTransfer',**arg),'Calendar',[
    *start(),cal_access(),*can_manage(),receipt('ownerTransfer',arg_id,t(auth+'tenant_id')),branch('replay',replay,'project','only_owner'),
    check('only_owner',eq(auth+'role','owner'),'FORBIDDEN'),precondition(auth+'row_version'),
    check('shared',eq(auth+'calendar.kind','shared'),'PRIMARY_CALENDAR_REQUIRED'),
    check('local',eq(cmd+'new_owner.tenant_id',t(auth+'facts.tenant_public_id')),'INVALID_ORGANIZER'),
    call('next_owner','calendar__participant',identity=t(cmd+'new_owner')),
    check('other',t('blocks.next_owner.outputs.result.member_id',op('ne',member)),'INVALID_ORGANIZER'),
    checked(call('write','calendar__transfer_owned',access=result('access'),participant=result('next_owner')),write=True,calendar_id=arg_id),
    finish(arg_id,written),call('project','calendar__project',calendar_id=arg_id)],result('project'),cas=True)


# Resolve invitees as the caller, before entering the event owner's write scope.
ev={'event_id':UUID}
eid=t(cmd+'event_id')
event_result=t(auth+'event')
event='params.event.'
def event_call():
    return call('access','calendar__event_access',event_id=eid)

def event_write(slug,**more):
    block=call('write','calendar__'+slug+'_owned',event=event_result,**more)
    block['inputs']['writeScope']=dict(fragmentUuid='calendar__event_subject',params=dict(event_id=eid))
    return block

for part in ['combine','public']:
    source=original('tasks__candidate_'+part)
    data=json.loads(json.dumps(source).replace('tasks__candidate_','calendar__candidate_').replace('tasks__list_policy','calendar__files_read_subject_policy')
       .replace('tasks__task_caller_scope','calendar__caller').replace('tasks__task_assignee_subject','calendar__recipient'))
    data['module']='calendar'
    save(F/(data['uuid']+'.json'),data)
candidate=obj(dict(**query_fields,search=dict(type='string',maxLength=100),**ev))
candidate['required'].remove('event_id')
endpoint('candidateList',candidate,'CandidatePage',[
    session(),branch('scoped',t(cmd+'event_id',opt(None),'not_null'),'access','local'),event_call(),
    check('can_invite',t(auth+'can_invite'),'FORBIDDEN'),
    call('local','contacts__member_list',department_id=None,include_descendants=False,q=t(cmd+'search'),limit=100,cursor=None),
    check('bounded',eq('blocks.local.outputs.result.next_cursor',None),'VALIDATION'),
    call('external','contacts__external_list',q=t(cmd+'search'),limit=100,cursor=None),
    check('complete',eq('blocks.external.outputs.result.next_cursor',None),'VALIDATION'),
    call('combined','calendar__candidate_combine',parts=[t('blocks.local.outputs.result.items'),t('blocks.external.outputs.result.items')]),
    loop('pick',t('blocks.combined.outputs.result.cards'),'candidate_public',dict(card=t('iteration.item'),search=t(cmd+'search')),'page',200),
    paging('candidateList',t('blocks.pick.outputs.results',p('array_filter',dict(properties=dict(include=dict(const=True)),required=['include']))),
        dict(search=t(cmd+'search'),event_id=t(cmd+'event_id',opt(None)),limit=t(cmd+'limit')))],result('page'),defaults=dict(**page_defaults,search=''))

def evmatch():
    return [cond('tenant_id',owner),cond('id',t(event+'id')),cond('row_version',t(event+'row_version')),cond('state','active')]

event_id=t(event+'id')
event_ver=t(event+'row_version',p('integer_add',1))
event_uuid=t(event+'public_id')
ev_receipt=dict(id=event_uuid,version=event_ver)
def commit_event(action):
    return [update('bump','cal_event',{},evmatch()),changed('bump'),
        record('attendee.'+action,event_uuid,event_ver,t(event+'calendar_id'),dict(version=event_ver),event_id,True)]

def party_start(name,ability):
    return [*start(),event_call(),check('permission',t(auth+ability),'FORBIDDEN'),
        receipt(name,eid,t(auth+'tenant_id')),branch('replay',replay,'project' if name=='attendeeAdd' else None,'active'),
        check('active',eq(auth+'event.state','active'),'EVENT_CANCELLED'),precondition(auth+'row_version')]

invite_req=body('attendeeAdd',**ev)
invite_req['properties']['attendees'].update(minItems=1)
party_kind=dict(enum=['required','optional'])
resolved=obj(dict(tenant_id=ID,member_id=ID,participation=party_kind))
leaf('calendar__resolve_attendee',dict(item=invite_req['properties']['attendees']['items']),resolved,[
    call('target','calendar__participant',identity=literal('item.identity'))],
    dict(**values('target',['tenant_id','member_id']),participation=literal('item.participation')))
event_where=[cond('tenant_id',owner),cond('event_id',event_id)]
leaf('calendar__attendees_owned',dict(event=any_object,targets=dict(type='array',items=resolved,minItems=1,maxItems=199)),receipt_shape,[
    clock(),loop('invite',literal('targets'),'invite',dict(tenant_id=owner,event_id=event_id,calendar_id=t(event+'calendar_id'),
        organizer_member_id=t(event+'organizer_member_id'),attendee_tenant_id=t('iteration.item.tenant_id'),
        attendee_member_id=t('iteration.item.member_id'),participation=t('iteration.item.participation')),'total',199),
    node('total','count',db('cal_attendee',conditions=[*event_where,cond('left_at',None,'ISNULL')]),['total']),
    check('bounded',t('blocks.total.outputs.total',op('le',200,'integer')),'VALIDATION'),*commit_event('invite')],ev_receipt)
endpoint('attendeeAdd',invite_req,'Event',[
    *party_start('attendeeAdd','can_invite'),
    loop('targets',t(cmd+'attendees'),'resolve_attendee',dict(item=t('iteration.item')),'write',199),
    event_write('attendees',targets=t('blocks.targets.outputs.results')),finish(eid,written),
    call('project','calendar__event_get',body=dict(event_id=eid))],result('project'),cas=True)


def row_list(name,table,columns,conditions,order='id',limit=1000):
    return node(name,'list',db(table,fields=columns.split(),conditions=conditions,
       orderBy=[dict(fieldName=order,direction='ASC')],limit=limit),['datas'])

def erase(name,table,conditions):
    return node(name,'delete',db(table,conditions=conditions),['affected'])

# Lock the series, resolve the caller or the named attendee from the visible
# roster, and change only that person's response/override/reminder rows.
actor_fields='attendee_id tenant_id tenant_public_id member_id member_public_id display_name account_status participation response left_at row_version'
leaf('calendar__attendee_match',dict(item=any_object,identity=schema('Identity')),card,[
    branch('tenant',eq('params.item.tenant_public_id',literal('identity.tenant_id')),'member',None),
    branch('member',eq('params.item.member_public_id',literal('identity.member_id')),None,None)],
    responses=dict(tenant_no=omitted,member_no=omitted,member_yes=dict(value=literal('item'))))
response_type=dict(enum=['accepted','tentative','declined','left'])
anchor=dict(type='string',maxLength=128)
resp_args=dict(event=any_object,person=who,scope=dict(enum=['single','following','all']),original_key=anchor,response=response_type)
def allow_empty(name,*keys):
    config=original('calendar__'+name)
    config['params']=[dict(key=k) if k in keys else k for k in config['params']]
    save(F/('calendar__'+name+'.json'),config)

def answer_conditions():
    return [cond('tenant_id',owner),cond('attendee_member_id',literal('person.member_id')),cond('attendee_tenant_id',literal('person.tenant_id'))]

answers=answer_conditions()+[cond('event_id',event_id)]
attendee_live=answers+[cond('left_at',None,'ISNULL')]
schedule=t(event+'schedule_version')
occs=t('blocks.instances.outputs.datas',p('array_map','/id'))
key=literal('original_key')
new_answer=literal('response')
answer_person=dict(tenant_id=owner,attendee_member_id=literal('person.member_id'),attendee_tenant_id=literal('person.tenant_id'))
in_range=cond('occurrence_id',occs,'IN')
# One occurrence stores a single override. Following truncates only the
# intersecting range, retaining the prefix and earlier instance overrides.
leaf('calendar__respond_owned',resp_args,receipt_shape,[
    clock(),check('not_organizer',t('params.person.member_id',op('ne',t(event+'organizer_member_id'))),'INVALID_ORGANIZER'),
    read('attendee','cal_attendee','id response',attendee_live,'update'),
    check('exists',t('blocks.attendee.outputs.data','not_null'),'FORBIDDEN'),
    branch('series',eq('params.scope','all'),'set_default','required'),
    check('required',t('params.original_key',op('ne','')),'VALIDATION'),
    read('occurrence','cal_occurrence','id schedule_version state',event_where+[cond('original_key',key)],'update'),
    check('instance',t('blocks.occurrence.outputs.data','not_null'),'EVENT_UNAVAILABLE'),
    check('active',eq('blocks.occurrence.outputs.data.state','active'),'EVENT_CANCELLED'),
    check('current',eq('blocks.occurrence.outputs.data.schedule_version',schedule),'VERSION_CONFLICT'),
    branch('single',eq('params.scope','single'),'override','truncate'),
    read('override','cal_rsvp','id row_version',answer_conditions()+[cond('occurrence_id',t('blocks.occurrence.outputs.data.id'))],'update'),
    branch('already',t('blocks.override.outputs.data','not_null'),'replace','uid'),
    uid(),dict(insert('create','cal_rsvp',dict(**answer_person,public_id=public,occurrence_id=t('blocks.occurrence.outputs.data.id'),
        response=new_answer,responded_at=stamp,responding_schedule_version=schedule)),nextBlock='single_stop'),
    update('replace','cal_rsvp',dict(response=new_answer,responded_at=stamp,responding_schedule_version=schedule),
        answer_conditions()+[cond('id',t('blocks.override.outputs.data.id')),cond('row_version',t('blocks.override.outputs.data.row_version'))]),
    dict(changed('replace'),nextBlock='single_stop'),
    erase('truncate','cal_response_rule',answers+[cond('start_key',key,'GE')]),
    update('close','cal_response_rule',dict(end_key=key),answers+[cond('start_key',key,'LT'),cond('end_key',None,'ISNULL')]),
    update('intersect','cal_response_rule',dict(end_key=key),answers+[cond('start_key',key,'LT'),cond('end_key',key,'GT')]),
    node('rule_id','randomId',dict(format='uuid'),['value']),
    dict(insert('rule','cal_response_rule',dict(**answer_person,public_id=t('blocks.rule_id.outputs.value'),event_id=event_id,
        response=new_answer,start_key=key,schedule_version=schedule)),nextBlock='instances'),
    branch('set_default',eq('params.response','left'),'depart','default'),
    update('depart','cal_attendee',dict(left_at=stamp,response='left',responded_at=stamp),attendee_live),
    dict(changed('depart'),nextBlock='clear_rules'),
    update('default','cal_attendee',dict(response=new_answer,responded_at=stamp),attendee_live),changed('default'),
    erase('clear_rules','cal_response_rule',answers),
    row_list('instances','cal_occurrence','id',event_where+[cond('original_key',key,'GE')]),
    check('budget',t('blocks.instances.outputs.datas.length',op('lt',1000)),'VALIDATION'),
    branch('empty',eq('blocks.instances.outputs.datas.length',0),'bump','clear_overrides'),
    erase('clear_overrides','cal_rsvp',answer_conditions()+[in_range]),
    branch('stop',eq('params.response','left'),'cancel','declined'),
    branch('declined',eq('params.response','declined'),'cancel','bump'),
    dict(update('cancel','cal_reminder',dict(state='cancelled'),[cond('tenant_id',owner),in_range,
        cond('recipient_tenant_id',literal('person.tenant_id')),cond('recipient_member_id',literal('person.member_id')),cond('state','pending')]),nextBlock='bump'),
    branch('single_stop',eq('params.response','left'),'cancel_one','declined_one'),
    branch('declined_one',eq('params.response','declined'),'cancel_one','bump'),
    update('cancel_one','cal_reminder',dict(state='cancelled'),[cond('tenant_id',owner),cond('occurrence_id',t('blocks.occurrence.outputs.data.id')),
        cond('recipient_tenant_id',literal('person.tenant_id')),cond('recipient_member_id',literal('person.member_id')),cond('state','pending')]),
    *commit_event('respond')],ev_receipt)
allow_empty('respond_owned','original_key')
for name in ('attendeeLeave','attendeeRemove','rsvpSet'):
    remove=name=='attendeeRemove'
    req=body(name,**ev)
    args=dict(scope='all',original_key='') if remove else dict(scope=t(cmd+'scope'),original_key=t(cmd+'original_key',opt('')))
    extra=[] if remove else [branch('all',eq(cmd+'scope','all'),'no_key','write'),
        check('no_key',t(cmd+'original_key',opt(''),op('eq','')),'VALIDATION')]
    if remove:
        extra=[routine('roster','read_calendar_attendee_facts',[eid],actor_fields,1000),
            loop('person',t('blocks.roster.outputs.datas'),'attendee_match',dict(item=t('iteration.item'),identity=t(cmd+'identity')),'locate'),
            call('locate','calendar__attendee_target',matches=selected('person'))]
    who_target=result('locate') if remove else dict(member_id=member,tenant_id=tenant)
    if remove:
        leaf('calendar__attendee_target',dict(matches=dict(type='array',items=any_object)),who,[
           check('match',eq('params.matches.length',1),'FORBIDDEN')],{k:t('params.matches[0].'+k)for k in ['tenant_id','member_id']})
    endpoint(name,req,'Mutation',[
        *party_start(name,'can_edit' if remove else 'attendee'),*extra,
        event_write('respond',person=who_target,response=t(cmd+'response') if name=='rsvpSet' else 'left',**args),finish(eid,written)],
        responses=dict(replay_yes=prior_ref,finish=dict(id=eid,version=written,replayed=False)),cas=True)


# Calendar archive reuses event cancellation for each future instance. The
# digest covers internal identity, occurrence versions and current bookings.
preview=body('calendarArchive',**arg)
timing=dict(type='string',format='date-time')
impact_shape=dict(type='array',items=schema('PreviewImpact'),maxItems=200)
item='params.item.'
itm=lambda k:t(item+k)
it=t('iteration.item')
calver=t('params.access.calendar.row_version',number)
booking_match=[cond('tenant_id',owner),cond('occurrence_id',itm('id')),cond('state',['confirmed','pending_approval'],'IN')]
def effect(action,summary):
    return dict(action=action,summary=summary,original_key=itm('original_key'),version=t(item+'row_version',number))

cancel=effect('cancel','取消未来日程实例')
release=effect('release','释放预订或撤销审批')
def action_plan(items):
    return dict(value=dict(occurrence=literal('item'),event_version=literal('event_version'),booking=t('blocks.room.outputs.data'),impact=items))
leaf('calendar__archive_candidate',dict(item=any_object,at=timing,event_version=ID),card,[
    branch('timed',eq(item+'time_kind','timed'),'future','day'),
    branch('future',t(item+'start_at',op('ge',literal('at'),'datetime')),'room',None),
    branch('day',t(item+'start_date',op('ge',t('params.at',p('datetime_normalize',dict(format='local_date',timeZone=itm('timezone')))))),'room',None),
    read('room','cal_booking','id room_id row_version state',booking_match,'update'),
    branch('booked',t('blocks.room.outputs.data','not_null'),None,None)],
    responses=dict(future_no=omitted,day_no=omitted,booked_yes=action_plan([cancel,release]),booked_no=action_plan([cancel])))
leaf('calendar__archive_series',dict(item=any_object,at=timing),obj(dict(items=dict(type='array'))),[
    row_list('instances','cal_occurrence','id event_id original_key row_version start_at start_date timezone time_kind',
        [cond('tenant_id',owner),cond('event_id',itm('id')),cond('state','active')]),
    check('budget',t('blocks.instances.outputs.datas.length',op('lt',1000)),'VALIDATION'),
    loop('plan',t('blocks.instances.outputs.datas'),'archive_candidate',dict(item=it,at=literal('at'),event_version=itm('row_version')),None)],
    dict(items=selected('plan')))
leaf('calendar__archive_digest',dict(id=ID,version=ID,items=dict(type='array',maxItems=200)),
    obj(dict(digest=dict(type='string'),impact=impact_shape)),[check('limit',t('params.items.length',op('le',200)),'VALIDATION')],
    dict(digest=signature,impact=t('params.items',p('array_map','/impact'),'array_flatten')))
leaf('calendar__archive_cancel',dict(item=any_object,at=timing),obj(dict(event_id=ID)),[
    call('cancel','calendar__event_cancel_one',occurrence=itm('occurrence'),at=literal('at'))],
    dict(event_id=itm('occurrence.event_id')))
leaf('calendar__archive_notify',dict(event_id=ID,at=timing),allowed,[
    node('stop','update',db('cal_room_request',fields=dict(stopped_at=literal('at'),updated_at=literal('at')),increments=dict(row_version='1'),
        conditions=[cond('tenant_id',owner),cond('event_id',literal('event_id')),cond('stopped_at',None,'ISNULL')]),['affected']),
    call('notify','calendar__event_notify',event_id=literal('event_id'),kind='cancellation')],dict(allowed=True))

preview_meta=dict(tenant_id=owner,calendar_id=own_cal,actor_tenant_id=tenant,actor_member_id=member,kind='archive')
preview_id=literal('preview_id')
pv='blocks.preview.outputs.data.'
leaf('calendar__archive_receipt',dict(access=obj(access),preview_id=UUID),schema('Preview'),[
    read('preview','cal_change_preview','public_id expires_at digest impact',[cond(k,v) for k,v in preview_meta.items()]+[cond('public_id',preview_id)]),
    check('found',t('blocks.preview.outputs.data','not_null'),'PREVIEW_STALE')],
    dict(id=preview_id,digest=t(pv+'digest'),expires_at=t(pv+'expires_at'),impact=t(pv+'impact'),warnings=[]))
snapshot='blocks.snapshot.outputs.result.'
stale='PREVIEW_STALE'
plan=t('blocks.series.outputs.results',p('array_map','/items'),'array_flatten')
def get_archive(name,id):
    return call(name,'calendar__archive_receipt',access=literal('access'),preview_id=id)

leaf('calendar__archive_owned',dict(access=obj(access),command=preview,replayed=boolean,replay_id=UUID),schema('Preview'),[
    branch('prior',literal('replayed'),'replay','live'),
    dict(get_archive('replay',literal('replay_id')),nextBlock=None),
    check('live',eq('params.access.calendar.archived_at',None),missing),clock(),
    row_list('events','cal_event','id row_version',[cond('tenant_id',owner),cond('calendar_id',own_cal),cond('state','active')]),
    check('bound',t('blocks.events.outputs.datas.length',op('lt',1000)),'VALIDATION'),
    loop('series',t('blocks.events.outputs.datas'),'archive_series',dict(item=it,at=stamp),'snapshot'),
    call('snapshot','calendar__archive_digest',id=own_cal,version=literal('access.row_version'),items=plan),
    branch('apply',t(cmd+'preview_id',opt(None),'not_null'),'preview','new'),
    check('new',t(cmd+'digest',opt(None),op('eq',None)),'VALIDATION'),uid(),
    insert('create','cal_change_preview',dict(**preview_meta,public_id=public,digest=t(snapshot+'digest'),
        request=dict(version=calver),impact=t(snapshot+'impact'),
        expires_at=t('blocks.clock.outputs.data.at',p('datetime_normalize',dict(offsetSeconds=300,precision='microsecond'))))),
    dict(get_archive('created',public),nextBlock=None),
    read('preview','cal_change_preview','id digest expires_at row_version',[cond(k,v) for k,v in preview_meta.items()]+[
        cond('public_id',t(cmd+'preview_id')),cond('applied_at',None,'ISNULL')],'update'),
    check('exists',t('blocks.preview.outputs.data','not_null'),stale),
    check('ttl',t(pv+'expires_at',op('gt',stamp,'datetime')),stale),
    check('digest',t(cmd+'digest',opt(''),op('eq',t(pv+'digest'))),stale),
    check('same',eq(pv+'digest',t(snapshot+'digest')),stale),
    update('consume','cal_change_preview',dict(applied_at=stamp),[cond('tenant_id',owner),cond('id',t(pv+'id')),cond('row_version',t(pv+'row_version'))]),changed('consume'),
    loop('cancel',plan,'archive_cancel',dict(item=it,at=stamp),'notify',200),
    loop('notify',t('blocks.cancel.outputs.results',p('array_map','/event_id'),'array_unique'),'archive_notify',dict(event_id=it,at=stamp),'set',200),
    modify('set','cal_calendar',owned_match(),dict(archived_at=stamp)),changed('set'),
    record('archive',arg_id,version_after,own_cal,dict(preview_id=t(cmd+'preview_id')),subject=True),
    get_archive('applied',t(cmd+'preview_id'))],responses={name:result(name) for name in ('created','applied','replay')})

def lifecycle(name):
    return [*start(),call('access','calendar__access_state',calendar_id=arg_id),
        check('shared',eq(auth+'calendar.kind','shared'),'PRIMARY_CALENDAR_REQUIRED'),
        *can_manage(),receipt(name,arg_id,t(auth+'tenant_id'))]

endpoint('calendarArchive',preview,'Preview',[
    *lifecycle('calendarArchive'),branch('replay',replay,'prior','version'),
    dict(checked(call('prior','calendar__archive_owned',access=result('access'),command=literal('command'),replayed=True,replay_id=t(prior+'id')),
        write=True,calendar_id=arg_id),nextBlock=None),
    precondition(auth+'row_version'),
    checked(call('write','calendar__archive_owned',access=result('access'),command=literal('command'),replayed=False,replay_id=arg_id),
        write=True,calendar_id=arg_id),
    finish(t('blocks.write.outputs.result.id'),t(auth+'row_version',number))],
    responses=dict(prior=result('prior'),finish=result('write')),cas=True)
leaf('calendar__restore_owned',dict(access=obj(access)),receipt_shape,[
    clock(),check('archived',t('params.access.calendar.archived_at','not_null'),missing),
    modify('restore','cal_calendar',owned_match(),dict(archived_at=None)),changed('restore'),
    record('restore',literal('access.calendar.public_id'),version_after,own_cal,dict(version=version_after),subject=True)],
    dict(id=literal('access.calendar.public_id'),version=version_after))
endpoint('calendarRestore',obj(arg),'Calendar',[
    *lifecycle('calendarRestore'),branch('replay',replay,'project','version'),precondition(auth+'row_version'),
    checked(call('write','calendar__restore_owned',access=result('access')),write=True,calendar_id=arg_id),
    finish(arg_id,written),call('project','calendar__project',calendar_id=arg_id)],result('project'),cas=True)

audit_cols='activity_id activity_public_id actor_tenant_public_id actor_member_public_id action created_at resource_public_id'
leaf('calendar__audit_item',dict(item=any_object),obj(dict(value=schema('Audit'))),[
    check('audit',t(item+'resource_public_id','not_null'),'FORBIDDEN')],
    dict(value=dict(id=itm('activity_public_id'),actor=dict(tenant_id=itm('actor_tenant_public_id'),member_id=itm('actor_member_public_id')),
        action=itm('action'),occurred_at=itm('created_at'),resource_id=itm('resource_public_id'),summary=itm('action'))))
endpoint('auditList',obj(dict(**query_fields)),'AuditPage',[
    session(),*admin(),routine('rows','read_calendar_audit_facts',['0'],audit_cols,1000),
    branch('full',eq('blocks.rows.outputs.datas.length',1000),'extra','items'),
    routine('extra','read_calendar_audit_facts',[t('blocks.rows.outputs.datas[999].activity_id')],audit_cols,1000),
    check('budget',eq('blocks.extra.outputs.datas.length',0),'VALIDATION'),
    loop('items',t('blocks.rows.outputs.datas'),'audit_item',dict(item=it),'page'),
    paging('auditList',t('blocks.items.outputs.results'),dict(limit=t(cmd+'limit')))],result('page'),defaults=page_defaults)

