"""Calendar v2 room and availability fragments.

Regenerate from the fixed migration manifest, never the current HTTP address.
"""
import json, os, re
from copy import deepcopy
from pathlib import Path
from messenger_dsl import (DB, F, ID, ROOT, ROOT_TX, TX, UUID, branch, call, check, clock, cond, eq, exists, graph,
                           leaf as write_leaf, node, obj, original, p, read, result, save, t, values)

DESIGN=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
SPECS=json.loads((DESIGN/'calendar/tech-doc/api/openapi.json').read_text())['components']['schemas']
OPS={o['operationId']:o for o in json.loads((DESIGN/'platform/dsl/operation-manifest.json').read_text())['operations'] if o['module']=='calendar'}
BOOL=dict(type='boolean')
NUM=dict(type='integer',minimum=0,maximum=2147483647)
VERSION={**NUM,'minimum':1}
HASH=dict(type='string',pattern='^[a-f0-9]{64}$')
KEY=dict(type='string',minLength=1,maxLength=128)
AT=dict(type='string',format='date-time')
CURSOR=dict(type='string',minLength=1,maxLength=2048)
OP=dict(type='string',pattern='^[a-zA-Z][a-zA-Z0-9_]{0,79}$')
TARGET=dict(type='string',minLength=1,maxLength=120)
RECEIPT=obj(dict(id=UUID,version=VERSION))
TENANT=t('identity.tenantId')
MEMBER=t('identity.memberId')
NOW=t('blocks.clock.outputs.data.at')
NUMERIC=p('integer_add',0)
PLUS=p('integer_add',dict(addend='1',representation='int64'))
LIST='LIST_UNAVAILABLE'
CAS='VERSION_CONFLICT'
CONFLICT='IDEMPOTENCY_CONFLICT'
STALE='CURSOR_STALE'


def leaf(name,fields,result_schema,steps,*args,**kwargs):
    write_leaf(name,fields,result_schema,deepcopy(steps),*args,**kwargs)

def db(table, **items):
    return dict(datasource=DB,table='feishu_admin.'+table,**items)


def uid(name='uuid'):
    return node(name,'randomId',dict(format='uuid'),['value'])


def create(name,table,fields,public_id=None):
    return node(name,'create',db(table,idField='public_id',fields=dict(public_id=public_id or t('blocks.uuid.outputs.value'),**fields)),['uuid'])


def update(name,table,fields,conditions,**increments):
    return node(name,'update',db(table,fields=fields,conditions=conditions,increments=dict(row_version='1',**increments)),['affected'])


def delete(name,table,conditions):
    return node(name,'delete',db(table,conditions=conditions),['affected'])


def one(name,code=CAS):
    return check(name+'_one',eq('blocks.'+name+'.outputs.affected',1),code)


def absent(path):
    return t(path,'not_null',p('compare',dict(operator='eq',type='strict',value=False)))

def cmp(path,op,kind,val):
    return t(path,p('compare',dict(operator=op,type=kind,value=val)))


def digest(path):
    return t(path,'canonical_json',p('digest','hex'))


def loop(name,items,target,params,following,maximum=1000):
    return dict(uuid=name,type='controller',functionName='for_each_controller',inputs=dict(items=items,maxItems=maximum,
                fragmentUuid=target,params=params),nodes=[dict(uuid=name+'_done',value='done',nextBlock=following)])


def routine(name,fn,args,fields,limit=1):
    return node(name,'callDbFunction',dict(datasource=DB,functionName='feishu_admin.'+fn,
         args=args,mode='read',fields=fields.split(),limit=limit),['data' if limit==1 else 'datas'])


def stop(block):
    return {**block,'nextBlock':None}


def default(path,fallback):
    return t(path,p('default_value',fallback))


def resolve_schema(schema):
    if isinstance(schema,list): return [resolve_schema(v) for v in schema]
    if not isinstance(schema,dict):return schema
    if '$ref' in schema:return resolve_schema(SPECS[schema['$ref'].split('/')[-1]])
    return {k:resolve_schema(v) for k,v in schema.items() if k not in ['example','default'] and (k!='description' or isinstance(v,dict))}


def spec(key):
    return resolve_schema(SPECS[key])


def begin(operation,tenant_id,target_key):
    return call('receipt','calendar__request_begin',tenant_id=tenant_id,operation=operation,target_key=target_key,
                key=t('params.key'),request_hash=digest('params'))


def finish(result_value):
    return call('finish','calendar__request_finish',id=t('blocks.receipt.outputs.result.id'),request_hash=digest('params'),result=result_value)


def exists_param(path):
    return t(path,p('default_value',[None,'missing']),'not_null')

def delegate(block,resolver,params,write=False):
    block['inputs']['writeScope' if write else 'readScope']=dict(fragmentUuid=resolver,params=params)
    return block

def cas(path):
    return check('cas',eq('params.if_match',{'template':'"{{'+path+'}}"'}),CAS)

def optional_fields(fn,*keys):
    definition=original(fn)
    definition['params']=[dict(key=k) if k in keys else k for k in definition['params']]
    save(F/(fn+'.json'),definition)


CATALOG={o['operation_id']:o for o in json.loads((DESIGN/'calendar/tech-doc/api/catalog.json').read_text())['operations']}
CHECK='VALIDATION'
DENY='FORBIDDEN'
ABSENT='ROOM_UNAVAILABLE'
CMD='params.command.'
MATCH=dict(type='string',pattern='^"[1-9][0-9]{0,9}"$')
NEW=t('blocks.uuid.outputs.value')
CURRENT='blocks.current.outputs.data.'
DATA='blocks.room.outputs.data.'
R='params.room.'
RID=t('params.room_id')
room_uuid=t(CMD+'room_id')
room_id=t(R+'id')
person=spec('Identity')
ROOM=spec('Room')
DEVICE=spec('RoomDevice')
HIERARCHY=spec('RoomHierarchy')
MUTATION=spec('Mutation')
ALLOWED=obj(dict(allowed=BOOL))
ANY=dict(type='object')
ID_NULL=dict(anyOf=[ID,dict(type='null')])
AT_NULL=dict(anyOf=[AT,dict(type='null')])
ROOM_FIELDS='id public_id tenant_id code name hierarchy_id room_type building floor capacity equipment booking_scope_id approval_required timezone opening_hours allowed_members max_duration_minutes horizon_days enabled row_version'
OWNER=[cond('tenant_id',TENANT)]
item=t('iteration.item')
index=t('iteration.index')
T='blocks.receipt.outputs.result.result.'
session=call('session','calendar__session')
lock=call('lock','organization__lock_tenant_exclusive',tenant_id=TENANT)
mfa=check('mfa',eq('identity.authLevel','admin_mfa'),'MFA_REQUIRED')

def opt(fn,*keys):
    definition=original(fn)
    definition['params']=[dict(key=k) if k in keys else k for k in definition['params']]
    for key in keys:definition['inputSchema']['required'].remove(key)
    save(F/(fn+'.json'),definition)

def api(operation):
    op=CATALOG[operation]
    info=OPS[operation]
    asset=Path(info['targetAssetFile']).stem
    target='calendar__'+asset[len('calendar_'):]
    method=info['target']['method']
    post=method=='POST'
    write=post and operation not in ['slotSuggest','freeBusyGet','roomDeviceHeartbeat']
    match=write and 'VERSION_CONFLICT' in op['error_codes']
    if operation=='roomDeviceCreate' or operation.endswith('Create'): match=False
    req=spec(operation+'Request')
    paths=re.findall(r'\{(\w+)\}',info['canonicalOperation'])
    req['properties'].update({k:UUID for k in paths})
    req['required']=[*paths,*req.get('required',[])]
    req['properties'].update(resolve_schema(op.get('query',{})))
    for name,value in req['properties'].items():
        if post and name in ['name','code','device_key','kind','room_type','building','floor']:value.update(minLength=1,pattern=r'\S')
        if name in ['equipment','allowed_members','members','people','required','optional'] and value.get('type')=='array':
            value['uniqueItems']=True
    if operation.endswith('Update'):req['minProperties']=len(paths)+1
    if operation=='roomDisablePreview':req['properties']['reason'].update(minLength=1,pattern=r'\S')
    if operation=='roomDisableApply':req['properties']['digest']=HASH
    if operation=='roomDeviceHeartbeat':
        for key in ['event_key','software_version']:req['properties'][key].update(minLength=1,pattern=r'\S')
    if operation=='roomList':
        req['oneOf']=[dict(required=['start_at','end_at']),{'not':dict(anyOf=[dict(required=[k]) for k in ['start_at','end_at']])}]
    if operation=='roomAvailability':req['required'].extend(['start','end','timezone'])
    if operation=='slotSuggest':req['properties']['required']['minItems']=1
    if operation=='freeBusyGet':req['properties']['people']['minItems']=1
    res=spec(op['response_type'])
    args=dict(command=t('request.body' if post else 'request.query'))
    headers={}
    if write:
        args['key']=t('request.header["Idempotency-Key"]')
        headers['Idempotency-Key']=KEY
    if match:
        args['if_match']=t('request.header["If-Match"]')
        headers['If-Match']=MATCH
    if operation=='roomDeviceHeartbeat':args['actor']=t('now',p('env_value','larkCalendarDeviceActor'))
    fields=[]
    for k in req['properties']:
        field=dict(key=k)
        if not post and k in ['limit','cursor','capacity_min','building']:
            field['processors']=[p('default_value',[dict(limit=50,cursor='',capacity_min=1,building='')[k],'missing'])]
            if k in ['limit','capacity_min']:field['processors'].append(NUMERIC)
            req['required'].append(k)
        fields.append(field)
    save(ROOT/'apis'/(asset+'.json'),dict(schemaVersion=2,module='calendar',uuid=info['reservedDslUuid'],alias=operation,
        method=method,request=dict(header=list(headers),query=[] if post else fields,body=fields if post else []),
        inputSchema=obj(dict(header=obj(headers),query=obj({}) if post else req,body=req if post else obj({}))),
        resultSchema=res,blocks=graph([call('command',target,**args)]),response=result('command')))
    for k,v in [('request',req),('response',res)]:save(ROOT/'contracts/calendar'/(asset[len('calendar_'):]+'.'+k+'.json'),v)
    if operation=='roomDeviceHeartbeat':return target,dict(command=req,actor=device_actor),res
    return target,dict(command=req,**({'key':KEY} if write else {}),**({'if_match':MATCH} if match else {})),res

def http(operation,steps,response=None,**kw):
    leaf(*api(operation),steps,response,tx=ROOT_TX,**kw)

def rows(name,table,fields,conditions,order='id',limit=201):
    return node(name,'list',db(table,fields=fields.split(),conditions=conditions,
       orderBy=[dict(fieldName=order,direction='ASC')],limit=limit),['datas'])
def joined(name,table,fields,conditions,relations,limit=200):
    return node(name,'page',db(table,fields=fields.split(),conditions=conditions,page=1,pageSize=limit,
        orderBy=[dict(fieldName='id',direction='ASC')],relations=relations),['datas','hasNextPage'])
def join(table,alias,key,**mapping):
    return dict(type='inner',table='feishu_admin.'+table,alias=alias,localField=key,foreignField='id',
         fields=[{'field':column,'as':k} for k,column in mapping.items()])
def claim(operation,target):
    return begin(operation,TENANT,target)
def clock_time():
    return node('now','currentTime',dict(),['value'])
def pick(path,value):
    return t(path,p('default_value',[value,'missing']))
def dims(path):
    return dict(tenant_id=t(path+'tenant_id'),member_id=t(path+'member_id'))
def actor_row(name='room',value=RID,lock='update'):
    return read(name,'cal_room',ROOM_FIELDS,[cond('public_id',value)],lock)
def optable(name):
    return t(name,p('default_value',[None,'missing']))
def selected(block,key='value',include='include'):
    return t('blocks.'+block+'.outputs.results',p('array_filter',dict(required=[include],
             properties={include:dict(const=True)})),p('array_map','/'+key))
def signs(name,events):
    return [call('audit','audit__record_calendar_change',action=name,id=events['id'],changes=events),
        call('event','platformjobs__emit_management',event='calendar.resources.changed',kind=name,id=events['id'],payload=events)]

# Only a live local member, resolved by Organization, may appear in room
# selectors. A public or internal member ID never substitutes for a session.
live=[cond('account_status','active'),cond('employment_status','active'),cond('deleted_at',None,'ISNULL')]
leaf('organization__calendar_room_identity',dict(tenant_id=ID,member_id=ID),obj(dict(identity=person,active=BOOL)),[
   read('tenant','tenant','public_id',[cond('id',t('params.tenant_id')),cond('status','active')]),
   exists('tenant',DENY),read('member','member','public_id employment_status account_status deleted_at',
       [cond('tenant_id',t('params.tenant_id')),cond('id',t('params.member_id'))]),exists('member',DENY),
   read('active','member','id',[cond('tenant_id',t('params.tenant_id')),cond('id',t('params.member_id')),*live])],
   dict(identity=dict(tenant_id=t('blocks.tenant.outputs.data.public_id'),member_id=t('blocks.member.outputs.data.public_id')),
        active=t('blocks.active.outputs.data','not_null')))
leaf('organization__calendar_room_person',dict(identity=person),obj(dict(id=ID)),[
   check('tenant',eq('params.identity.tenant_id',t('identity.tenantPublicId')),CHECK),
   read('person','member','id',[*OWNER,cond('public_id',t('params.identity.member_id')),*live]),exists('person',CHECK)],
   dict(id=t('blocks.person.outputs.data.id')))
leaf('calendar__room_white_list',dict(identities=dict(type='array',items=person,maxItems=200)),ALLOWED,[
   check('present',t('params.identities','not_null'))],dict(allowed=cmp('params.identities.length','gt','integer',0)),tx=None)
leaf('calendar__room_audience',dict(room=ANY,actor_member_id=ID),ALLOWED,[
   branch('enabled',t(R+'enabled','boolean_value'),'actor',None),
   call('actor','organization__calendar_room_identity',tenant_id=t(R+'tenant_id'),member_id=t('params.actor_member_id')),
   branch('active',t('blocks.actor.outputs.result.active'),'scope',None),
   branch('scope',t(R+'booking_scope_id','not_null'),'membership','limited'),
   call('membership','organization__file_quota_scope_member',scope_id=t(R+'booking_scope_id'),member_id=t('params.actor_member_id')),
   branch('included',t('blocks.membership.outputs.result.matched'),'limited',None),
   branch('limited',cmp(R+'allowed_members.length','gt','integer',0),'whitelist',None),
   call('whitelist','calendar__room_white_list',identities=t(R+'allowed_members',p('array_filter',dict(
       properties=dict(tenant_id=dict(const=t('blocks.actor.outputs.result.identity.tenant_id')),
                       member_id=dict(const=t('blocks.actor.outputs.result.identity.member_id'))),required=['member_id','tenant_id']))))],
   responses=dict(enabled_no=dict(allowed=False),active_no=dict(allowed=False),included_no=dict(allowed=False),
      limited_no=dict(allowed=True),whitelist=dict(allowed=t('blocks.whitelist.outputs.result.allowed'))))

# time_availability is a pure bounded operation. The DSL chooses which room
# state, blocks and confirmed reservations are relevant to the decision.
leaf('calendar__time_windows',dict(input=ANY),obj(dict(data=ANY)),[
    check('provided',t('params.input','not_null'),CHECK)],dict(data=t('params.input','time_availability')),tx=None)
def overlap(start,end):
    return [cond('start_at',end,'LT'),cond('end_at',start,'GT')]
def active_blocks(room,start,end):
    return rows('blocks','cal_room_block','start_at end_at',[cond('room_id',room),cond('revoked_at',None,'ISNULL'),
             *overlap(start,end)],'start_at',1000)
def occupied(room,start,end):
    return rows('bookings','cal_booking','start_at end_at',[cond('room_id',room),cond('state','confirmed'),
             *overlap(start,end)],'start_at',1000)
def interval_fields(start,end):
    return dict(operation='window',timezone=t(R+'timezone'),weekly=t(R+'opening_hours'),start_at=start,end_at=end)
start=t('params.start_at')
end=t('params.end_at')
period=dict(start_at=AT,end_at=AT)
WINDOW='blocks.window.outputs.result.data.'
leaf('calendar__room_time_allowed',dict(room=ANY,**period),ALLOWED,[
   clock(),active_blocks(room_id,start,end),
   check('complete',cmp('blocks.blocks.outputs.datas.length','lt','integer',1000),CHECK),
   call('window','calendar__time_windows',input=dict(**interval_fields(start,end),blocked=t('blocks.blocks.outputs.datas'),
       anchor=NOW,horizon_days=t(R+'horizon_days',NUMERIC),duration_limit=t(R+'max_duration_minutes',NUMERIC))),
   branch('open',t(WINDOW+'open'),'duration',None),
   branch('duration',t(WINDOW+'within_duration'),'horizon',None),
   branch('horizon',t(WINDOW+'within_horizon'),'future',None),
   branch('future',t(WINDOW+'not_past'),None,None)],
   responses={k:dict(allowed=k=='future_yes') for k in ['open_no','duration_no','horizon_no','future_no','future_yes']})
eligibility=obj(dict(allowed=BOOL,room=dict(anyOf=[ANY,dict(type='null')])))
NO=dict(allowed=False,room=None)
YES=dict(allowed=True,room=t('blocks.room.outputs.data'))
leaf('calendar__room_eligibility',dict(room_id=UUID,actor_member_id=ID,**period),eligibility,[
    actor_row(),branch('present',t('blocks.room.outputs.data','not_null'),'audience',None),
    call('audience','calendar__room_audience',room=t('blocks.room.outputs.data'),actor_member_id=pick('params.actor_member_id',MEMBER)),
    branch('allowed',t('blocks.audience.outputs.result.allowed'),'window',None),
    branch('window',exists_param('params.start_at'),'time','missing_end'),
    stop(check('missing_end',t('params.end_at',p('default_value',[None,'missing']),p('compare',dict(operator='eq',value=None))),CHECK)),
    call('time','calendar__room_time_allowed',room=t('blocks.room.outputs.data'),start_at=start,end_at=end),
    branch('within',t('blocks.time.outputs.result.allowed'),None,None)],
    responses=dict(present_no=NO,allowed_no=NO,missing_end=YES,within_yes=YES,within_no=NO))
opt('calendar__room_eligibility','actor_member_id','start_at','end_at')


# Scope selection is Organization's responsibility. A delegated administrator
# can operate only on rooms explicitly granted or not explicitly excluded.
scope=t('blocks.grant.outputs.data.scope_id')
leaf('organization__calendar_room_assignment',dict(assignment=ANY,permission=ID,room_id=ID_NULL,at=AT),ALLOWED,[
    call('grant_ok','organization__role_permission',assignment_id=t('params.assignment.id'),actor_id=MEMBER,
         permission_id=t('params.permission'),at=t('params.at')),
    branch('active',t('blocks.grant_ok.outputs.result.matched'),'grant',None),
    read('grant','admin_role_grant','scope_id',[*OWNER,cond('role_id',t('params.assignment.role_id')),
          cond('permission_id',t('params.permission'))]),exists('grant',DENY),
    read('scope','scope_set','base_mode domain',[*OWNER,cond('id',scope)]),exists('scope',DENY),
    branch('rooms',eq('blocks.scope.outputs.data.domain','room'),'target','global'),
    stop(call('global','organization__scope_is_global',scope_id=scope)),
    branch('target',t('params.room_id','not_null'),'membership','all'),
    read('membership','scope_room','effect',[*OWNER,cond('scope_id',scope),cond('target_id',RID)]),
    branch('rule',t('blocks.membership.outputs.data','not_null'),'include','default'),
    branch('include',eq('blocks.membership.outputs.data.effect','include'),None,None),
    branch('default',eq('blocks.scope.outputs.data.base_mode','all'),None,None),
    branch('all',eq('blocks.scope.outputs.data.base_mode','all'),'exclusion',None),
    read('exclusion','scope_room','id',[*OWNER,cond('scope_id',scope),cond('effect','exclude')])],
    responses={**{k:dict(allowed=k in ['include_yes','default_yes']) for k in [
       'active_no','include_yes','include_no','default_yes','default_no','all_no']},
       'global':dict(allowed=t('blocks.global.outputs.result.matched')),
       'exclusion':dict(allowed=absent('blocks.exclusion.outputs.data'))})
optional_fields('organization__calendar_room_assignment','room_id')
leaf('organization__calendar_room_permission',dict(room_id=ID_NULL),ALLOWED,[
   read('permission','permission','id',[cond('code','calendar.resources.manage')],None),
   branch('known',t('blocks.permission.outputs.data','not_null'),'roles',None),
   joined('roles','admin_assignment','id role_id',[*OWNER,cond('member_id',MEMBER),cond('revoked_at',None,'ISNULL')],[],100),
   check('bounded',eq('blocks.roles.outputs.hasNextPage',False),DENY),clock_time(),
   loop('proofs',t('blocks.roles.outputs.datas'),'organization__calendar_room_assignment',dict(assignment=item,
       permission=t('blocks.permission.outputs.data.id'),at=t('blocks.now.outputs.value'),room_id=RID),'allowed',100),
   call('allowed','organization__permission_any',matches=t('blocks.proofs.outputs.results',p('array_filter',dict(required=['allowed'],properties=dict(allowed=dict(const=True))))))],
   responses=dict(known_no=dict(allowed=False),allowed=dict(allowed=t('blocks.allowed.outputs.result.allowed'))))
optional_fields('organization__calendar_room_permission','room_id')
leaf('calendar__room_manager',dict(room_id=ID,delegate=BOOL),ALLOWED,[
   branch('strong',eq('identity.authLevel','admin_mfa'),'delegate',None),
   branch('delegate',t('params.delegate'),'appointed','permission'),
   read('appointed','cal_room_admin','id',[*OWNER,cond('room_id',RID),cond('member_id',MEMBER)]),
   branch('matched',t('blocks.appointed.outputs.data','not_null'),None,'permission'),
   call('permission','organization__calendar_room_permission',room_id=RID)],
   responses=dict(strong_no=dict(allowed=False),matched_yes=dict(allowed=True),
        permission=dict(allowed=t('blocks.permission.outputs.result.allowed'))))
def global_admin():
    return [lock,session,mfa,call('admin','organization__calendar_room_permission',room_id=None),
         check('permitted',t('blocks.admin.outputs.result.allowed'),DENY)]
def room_admin(delegate=True,room=room_uuid):
    return [lock,session,mfa,actor_row(value=room),exists('room',ABSENT),
         call('admin','calendar__room_manager',room_id=t(DATA+'id'),delegate=delegate),
         check('permitted',t('blocks.admin.outputs.result.allowed'),DENY)]
def room_acl():
    return [session,actor_row(value=room_uuid,lock='share'),exists('room',ABSENT),
         call('audience','calendar__room_audience',room=t('blocks.room.outputs.data'),actor_member_id=MEMBER),
         call('admin','calendar__room_manager',room_id=t(DATA+'id'),delegate=True),
         branch('manage',t('blocks.admin.outputs.result.allowed'),'view','visible'),
         check('visible',t('blocks.audience.outputs.result.allowed'),ABSENT)]
leaf('organization__calendar_room_scope',dict(public_id=UUID),obj(dict(id=ID)),[
    read('scope','scope_set','id',[*OWNER,cond('public_id',t('params.public_id')),cond('domain','people')]),
    exists('scope',DENY)],dict(id=t('blocks.scope.outputs.data.id')))
leaf('organization__calendar_room_scope_public',dict(id=ID),obj(dict(public_id=UUID)),[
    read('scope','scope_set','public_id',[*OWNER,cond('id',t('params.id')),cond('domain','people')]),
    exists('scope',DENY)],dict(public_id=t('blocks.scope.outputs.data.public_id')))


# Room lists share authenticated, query-bound cursors. Their public limit is
# 200 instead of the task/calendar command default of 100.
pager=original('calendar__command_page')
pager['uuid']='calendar__room_page'
pager['resultSchema']['properties']['items']['maxItems']=200
iteration=next(n for n in pager['blocks'] if n['uuid']=='slice')
iteration['inputs']['maxItems']=200
iteration['inputs']['params']['item']=dict(value=item)
iteration['inputs']['items']['processors'][0]['param'][1]=200
save(F/'calendar__room_page.json',pager)
def page(operation,items,**filters):
    return call('page','calendar__room_page',scope=operation,items=items,
        filters=dict(limit=t(CMD+'limit'),**filters),cursor=t(CMD+'cursor'))
def no_more(name='items'):
    return check('bounded',cmp('blocks.'+name+'.outputs.datas.length','lt','integer',1000),CHECK)
def replay(target='prior',first='clock'):
    return branch('replay',t('blocks.receipt.outputs.result.replayed'),target,first)
def first_change(op,target):
    return [claim(op,target),replay(),clock()]
def changed(op,public_id,version):
    receipt=dict(id=public_id,version=version)
    return [*signs(op,receipt),finish(receipt)]
def increment(path):
    return t(path,NUMERIC,p('integer_add',1))
def none(name,code=CHECK):
    return check(name+'_none',absent('blocks.'+name+'.outputs.data'),code)
def scope_valid():
    return call('scope','organization__calendar_room_scope',public_id=t('params.settings.booking_scope_id'))
H='cal_room_hierarchy'
HID=t(CMD+'hierarchy_id')
H_FIELDS='id public_id parent_id name settings sort_order row_version'
H_ITEM='params.entry.'
h_settings=HIERARCHY['properties']['settings']
def hierarchy_item(name,value):
    return read(name,H,H_FIELDS,[*OWNER,cond('public_id',value)])
def hierarchy_view(name,value):
    return call(name,'calendar__room_hierarchy_public',public_id=value)
def hierarchy_tree(name,value):
    return node(name,'treeQuery',db(H,startIds=[value],fields=['id','public_id','settings'],direction='ancestors'),['datas'])
def filter_schema(**mapping):
    return p('array_filter',dict(required=list(mapping),properties=mapping))
def sorted_by(key,kind='integer'):
    return p('array_sort',dict(keys=[dict(pointer='/'+key,type=kind,direction='asc')]))
def present(name):
    return check(name+'_nonempty',cmp('blocks.'+name+'.outputs.datas.length','gt','integer',0),CHECK)
def no_rows(name):
    return check(name+'_none',eq('blocks.'+name+'.outputs.datas.length',0),CHECK)
def recently_changed(name):
    return [cond('id',t(name+'id')),cond('row_version',t(name+'row_version'))]

leaf('calendar__room_merge',dict(parts=dict(type='array',items=ANY)),ANY,[
    check('present',t('params.parts','not_null'),CHECK)],t('params.parts','object_merge'),tx=None)
def merge(name,*parts):
    return call(name,'calendar__room_merge',parts=list(parts))

h_value=dict(id=t(H_ITEM+'public_id'),name=t(H_ITEM+'name'),settings=t(H_ITEM+'settings'),
    sort_order=t(H_ITEM+'sort_order',NUMERIC),version=t(H_ITEM+'row_version',NUMERIC))
leaf('calendar__room_hierarchy_view',dict(entry=ANY),HIERARCHY,[
    branch('parent',t(H_ITEM+'parent_id','not_null'),'find','root'),
    read('find',H,'public_id',[*OWNER,cond('id',t(H_ITEM+'parent_id'))]),exists('find',CHECK),
    stop(merge('nested',h_value,dict(parent_id=t('blocks.find.outputs.data.public_id')))),merge('root',h_value)],
    responses=dict(root=result('root'),nested=result('nested')))
leaf('calendar__room_hierarchy_public',dict(public_id=UUID),HIERARCHY,[
   hierarchy_item('current',t('params.public_id')),exists('current',CHECK),
   call('view','calendar__room_hierarchy_view',entry=t('blocks.current.outputs.data'))],result('view'))
leaf('calendar__room_settings_validate',dict(settings=h_settings),ALLOWED,[
    branch('specified',exists_param('params.settings.booking_scope_id'),'scope',None),scope_valid()],
    responses=dict(specified_no=dict(allowed=True),scope=dict(allowed=True)))
leaf('calendar__room_hierarchy_parent',dict(parent_id=dict(anyOf=[UUID,dict(type='null')]),current_id=ID_NULL),obj(dict(id=ID_NULL)),[
    branch('selected',t('params.parent_id','not_null'),'parent',None),
    hierarchy_item('parent',t('params.parent_id')),exists('parent',CHECK),
    hierarchy_tree('ancestors',t('blocks.parent.outputs.data.id')),
    check('depth',cmp('blocks.ancestors.outputs.datas.length','lt','integer',33),CHECK),
    check('no_cycle',t('blocks.ancestors.outputs.datas',
        filter_schema(node=dict(required=['id'],properties=dict(id=dict(const=t('params.current_id'))))),
        'canonical_json',p('compare',dict(operator='eq',type='strict',value='[]'))),CHECK)],
    responses=dict(selected_no=dict(id=None),no_cycle=dict(id=t('blocks.parent.outputs.data.id'))))
optional_fields('calendar__room_hierarchy_parent','parent_id','current_id')
http('roomHierarchyList',[
    *global_admin(),rows('items',H,H_FIELDS,OWNER,'sort_order',1000),no_more(),
    loop('views',t('blocks.items.outputs.datas'),'calendar__room_hierarchy_view',dict(entry=item),'page'),
    page('roomHierarchyList',t('blocks.views.outputs.results'))],result('page'))
for op in ['roomHierarchyCreate','roomHierarchyUpdate','roomHierarchyDelete']:
    insert=op.endswith('Create')
    remove=op.endswith('Delete')
    public_id=NEW if insert else HID
    version=1 if insert else increment(CURRENT+'row_version')
    cmds=[*global_admin(),*first_change(op,'hierarchy' if insert else HID)]
    if not insert: cmds.extend([hierarchy_item('current',HID),exists('current',CHECK),cas(CURRENT+'row_version')])
    if remove:
        cmds.extend([read('child',H,'id',[*OWNER,cond('parent_id',t(CURRENT+'id'))]),none('child'),
            read('reference','cal_room','id',[*OWNER,cond('hierarchy_id',t(CURRENT+'id'))]),none('reference'),
            delete('remove',H,recently_changed(CURRENT)),one('remove'),*signs(op,dict(id=public_id,version=version)),
            stop(finish(dict(id=public_id,version=version))),
            check('prior',eq(T+'id',HID),CONFLICT)])
        success=dict(id=public_id,version=version,replayed=False)
        http(op,cmds,responses=dict(finish=success,prior=dict(id=HID,version=t(T+'version'),replayed=True)))
        continue
    def hp(name,fallback):
        return pick(CMD+name,fallback if insert else t(CURRENT+name))
    fields=dict(name=t(CMD+'name') if insert else hp('name',''),settings=hp('settings',{}),
        sort_order=hp('sort_order',0),parent_id=t('blocks.parent.outputs.result.id'))
    cmds.extend([call('settings','calendar__room_settings_validate',settings=fields['settings'])])
    if not insert:
        cmds.extend([call('original','calendar__room_hierarchy_view',entry=t('blocks.current.outputs.data'))])
    cmds.extend([call('parent','calendar__room_hierarchy_parent',
        parent_id=pick(CMD+'parent_id',None if insert else optable('blocks.original.outputs.result.parent_id')),
        current_id=None if insert else t(CURRENT+'id'))])
    if insert:cmds.extend([uid(),create('save',H,dict(tenant_id=TENANT,**fields))])
    else:cmds.extend([update('save',H,dict(updated_at=NOW,**fields),recently_changed(CURRENT)),one('save')])
    cmds.extend([*changed(op,public_id,version),stop(hierarchy_view('saved',public_id)),hierarchy_view('prior',t(T+'id'))])
    http(op,cmds,responses=dict(saved=result('saved'),prior=result('prior')))


# Resolve each supported key separately. A nearer ancestor may override one key
# without clearing unrelated defaults or silently changing existing rooms.
DEFAULT_WEEK=[dict(weekday=i,start='08:00',end='20:00') for i in range(1,6)]
DEFAULTS=dict(approval_required=False,max_duration_minutes=480,booking_scope_id=None)
resolved=obj(dict(approval_required=BOOL,max_duration_minutes=NUM,booking_scope_id=dict(anyOf=[UUID,dict(type='null')]),hierarchy_id=ID_NULL))
def by_ancestor(key):
    return t('blocks.ancestors.outputs.datas',
        filter_schema(node=dict(required=['settings'],properties=dict(settings=dict(required=[key])))),
        sorted_by('depth','number'),p('array_map','/node/settings/'+key))
leaf('calendar__room_inherit',dict(approval_required=dict(type='array'),max_duration_minutes=dict(type='array'),
        booking_scope_id=dict(type='array'),hierarchy_id=ID),resolved,[
        check('valid',t('params.hierarchy_id','not_null'),CHECK)],
    {**{k:pick('params.'+k+'[0]',v) for k,v in DEFAULTS.items()},'hierarchy_id':t('params.hierarchy_id')},tx=None)
leaf('calendar__room_defaults',dict(hierarchy_id=dict(anyOf=[UUID,dict(type='null')])),obj(dict(defaults=resolved)),[
    branch('chosen',t('params.hierarchy_id','not_null'),'selected',None),
    hierarchy_item('selected',t('params.hierarchy_id')),exists('selected',CHECK),
    hierarchy_tree('ancestors',t('blocks.selected.outputs.data.id')),
    call('inherit','calendar__room_inherit',hierarchy_id=t('blocks.selected.outputs.data.id'),
         **{k:by_ancestor(k) for k in DEFAULTS})],
    responses=dict(chosen_no=dict(defaults={**DEFAULTS,'hierarchy_id':None}),inherit=dict(defaults=result('inherit'))))
optional_fields('calendar__room_defaults','hierarchy_id')
leaf('calendar__room_scope_resolve',dict(booking_scope_id=dict(anyOf=[UUID,dict(type='null')])),obj(dict(id=ID_NULL)),[
    branch('selected',t('params.booking_scope_id','not_null'),'scope',None),
    call('scope','organization__calendar_room_scope',public_id=t('params.booking_scope_id'))],
    responses=dict(selected_no=dict(id=None),scope=dict(id=t('blocks.scope.outputs.result.id'))))
optional_fields('calendar__room_scope_resolve','booking_scope_id')
extra=obj(dict(extra=ANY))
leaf('calendar__room_scope_view',dict(room=ANY),extra,[
    branch('selected',t(R+'booking_scope_id','not_null'),'scope',None),
    call('scope','organization__calendar_room_scope_public',id=t(R+'booking_scope_id'))],
    responses=dict(selected_no=dict(extra={}),scope=dict(extra=dict(booking_scope_id=t('blocks.scope.outputs.result.public_id')))))
leaf('calendar__room_hierarchy_ref',dict(room=ANY),extra,[
    branch('selected',t(R+'hierarchy_id','not_null'),'parent',None),
    read('parent',H,'public_id',[*OWNER,cond('id',t(R+'hierarchy_id'))]),exists('parent',CHECK)],
    responses=dict(selected_no=dict(extra={}),parent_exists=dict(extra=dict(hierarchy_id=t('blocks.parent.outputs.data.public_id')))))
leaf('calendar__room_admin_view',dict(room=ANY,admin=BOOL),extra,[
    branch('authorized',t('params.admin'),'lookup',None),
    rows('lookup','cal_room_admin','member_id',[*OWNER,cond('room_id',room_id)]),
    check('bounded',cmp('blocks.lookup.outputs.datas.length','le','integer',200),CHECK),
    loop('admins',t('blocks.lookup.outputs.datas'),'organization__calendar_room_identity',
        dict(member_id=t('iteration.item.member_id'),tenant_id=TENANT),'scope',200),
    call('scope','calendar__room_scope_view',room=t('params.room')),
    merge('visible',dict(admins=t('blocks.admins.outputs.results',p('array_map','/identity')),allowed_members=t(R+'allowed_members')),
         t('blocks.scope.outputs.result.extra'))],
    responses=dict(authorized_no=dict(extra={}),visible=dict(extra=result('visible'))))
room_public=dict(id=t(R+'public_id'),version=t(R+'row_version',NUMERIC),
    **{k:t(R+k) for k in 'code name room_type building floor timezone equipment opening_hours'.split()},
    **{k:t(R+k,NUMERIC) for k in 'capacity max_duration_minutes horizon_days'.split()},
    enabled=t(R+'enabled','boolean_value'),approval_required=t(R+'approval_required','boolean_value'),
    can_book=t('params.can_book'))
leaf('calendar__room_view',dict(room=ANY,admin=BOOL,can_book=BOOL),ROOM,[
    call('hierarchy','calendar__room_hierarchy_ref',room=t('params.room')),
    call('admin','calendar__room_admin_view',room=t('params.room'),admin=t('params.admin')),
    merge('complete',room_public,t('blocks.hierarchy.outputs.result.extra'),t('blocks.admin.outputs.result.extra'))],result('complete'))
def view(name='view',source='blocks.room.outputs.data',admin=t('blocks.admin.outputs.result.allowed')):
    return call(name,'calendar__room_view',room=t(source),admin=admin,can_book=t('blocks.audience.outputs.result.allowed'))
leaf('calendar__room_mutation_view',dict(public_id=UUID),ROOM,[
    actor_row(value=t('params.public_id'),lock='share'),exists('room',ABSENT),
    call('audience','calendar__room_audience',room=t('blocks.room.outputs.data'),actor_member_id=MEMBER),
    view(admin=True)],result('view'))
http('roomGet',[*room_acl(),view()],result('view'))

leaf('calendar__room_validate_patch',dict(room=ANY,command=ANY,at=AT),ALLOWED,[
    check('disable_forbidden',pick(CMD+'enabled',True),CHECK),
    read('bookings','cal_booking','id',[cond('room_id',room_id)]),
    branch('booked',t('blocks.bookings.outputs.data','not_null'),'timezone',None),
    check('timezone',t(CMD+'timezone',p('default_value',[t(R+'timezone'),'missing']),
        p('compare',dict(operator='eq',type='strict',value=t(R+'timezone')))),'ROOM_TIMEZONE_IMMUTABLE'),
    read('future','cal_booking','id',[cond('room_id',room_id),cond('state','confirmed'),cond('end_at',t('params.at'),'GT')]),
    branch('occupied',t('blocks.future.outputs.data','not_null'),'capacity',None),
    check('capacity',t(CMD+'capacity',p('default_value',[t(R+'capacity'),'missing']),
        p('compare',dict(operator='eq',type='integer',value=t(R+'capacity')))),CHECK),
    check('hours',t(CMD+'opening_hours',p('default_value',[t(R+'opening_hours'),'missing']),'canonical_json',
       p('compare',dict(operator='eq',type='strict',value=t(R+'opening_hours','canonical_json')))),CHECK)],
    responses={k:dict(allowed=True) for k in ['booked_no','occupied_no','hours']})
def mutation_view(name,public_id):
    return call(name,'calendar__room_mutation_view',public_id=public_id)
def saved_room(op,public_id,version):
    return [*changed(op,public_id,version),stop(mutation_view('saved',public_id)),mutation_view('prior',t(T+'id'))]
replay_responses=dict(saved=result('saved'),prior=result('prior'))
for op in ('roomCreate','roomUpdate'):
    insert=op=='roomCreate'
    public_id=NEW if insert else room_uuid
    cmds=[*(global_admin() if insert else room_admin()),*first_change(op,'room' if insert else room_uuid)]
    if not insert:
        cmds.extend([cas(DATA+'row_version'),call('validate','calendar__room_validate_patch',room=t('blocks.room.outputs.data'),
          command=t('params.command'),at=NOW),call('previous','calendar__room_mutation_view',public_id=public_id)])
    source='blocks.previous.outputs.result.'
    def rp(field,value):
        return pick(CMD+field,value if insert else t(source+field))
    def rp_nullable(field,value):
        return pick(CMD+field,value if insert else optable(source+field))
    fields={k:t(CMD+k) if insert else rp(k,None) for k in 'code name building floor capacity timezone'.split()}
    for k,v in dict(room_type='standard',opening_hours=DEFAULT_WEEK,equipment=[],allowed_members=[],enabled=True).items():
        fields[k]=rp(k,v)
    defaults='blocks.defaults.outputs.result.defaults.'
    fields.update(hierarchy_id=t(defaults+'hierarchy_id'),booking_scope_id=t('blocks.scope.outputs.result.id'),
       approval_required=rp('approval_required',t(defaults+'approval_required')),
       max_duration_minutes=rp('max_duration_minutes',t(defaults+'max_duration_minutes')))
    cmds.extend([call('defaults','calendar__room_defaults',hierarchy_id=rp_nullable('hierarchy_id',None)),
        call('scope','calendar__room_scope_resolve',booking_scope_id=rp_nullable('booking_scope_id',t(defaults+'booking_scope_id'))),
        read('duplicate','cal_room','id',[*OWNER,cond('code',fields['code']),
          *([] if insert else [cond('id',t(DATA+'id'),'NEQ')])]),none('duplicate'),
        call('valid','calendar__time_windows',input=dict(operation='validate',timezone=fields['timezone'],weekly=fields['opening_hours'])),
        loop('persons',fields['allowed_members'],'organization__calendar_room_person',dict(identity=item),'uuid' if insert else 'save',200)])
    if insert:cmds.extend([uid(),create('save','cal_room',dict(tenant_id=TENANT,horizon_days=90,**fields))])
    else:cmds.extend([update('save','cal_room',dict(**fields,updated_at=NOW),recently_changed(DATA)),one('save')])
    cmds.extend(saved_room(op,public_id,1 if insert else increment(DATA+'row_version')))
    http(op,cmds,responses=replay_responses)
leaf('calendar__room_assign_admin',dict(room_id=ID,identity=person),ALLOWED,[
    call('person','organization__calendar_room_person',identity=t('params.identity')),
    uid(),create('assign','cal_room_admin',dict(tenant_id=TENANT,room_id=RID,member_id=t('blocks.person.outputs.result.id')))],
    dict(allowed=True))
op='roomAdminsSet'
http(op,[*room_admin(False),*first_change(op,room_uuid),cas(DATA+'row_version'),
    delete('prior_admins','cal_room_admin',[*OWNER,cond('room_id',t(DATA+'id'))]),
    loop('assign',t(CMD+'members'),'calendar__room_assign_admin',dict(room_id=t(DATA+'id'),identity=item),'save',200),
    update('save','cal_room',dict(updated_at=NOW),recently_changed(DATA)),one('save'),
    *saved_room(op,room_uuid,increment(DATA+'row_version'))],responses=replay_responses)


# Materialize visibility before pagination and count. A time filter checks the
# requester's eligibility and then only confirmed bookings, using [start,end).
def empty_after(path,*ops):
    return t(path,*ops,'canonical_json',p('compare',dict(operator='eq',type='strict',value='[]')))
empty_result=dict(include=False,value={})
leaf('calendar__room_candidate',dict(room=ANY,command=ANY),obj(dict(include=BOOL,value=ANY)),[
    call('audience','calendar__room_audience',room=t('params.room'),actor_member_id=MEMBER),
    call('admin','calendar__room_manager',room_id=room_id,delegate=True),
    branch('manage',t('blocks.admin.outputs.result.allowed'),'location','visible'),
    branch('visible',t('blocks.audience.outputs.result.allowed'),'location',None),
    branch('location',eq(CMD+'building',''),'equipment','match'),
    branch('match',eq(CMD+'building',t(R+'building')),'equipment',None),
    branch('equipment',exists_param(CMD+'equipment'),'missing','period'),
    branch('missing',empty_after(R+'equipment',p('array_filter',dict(const=t(CMD+'equipment')))),None,'period'),
    branch('period',exists_param(CMD+'start_at'),'bookable','view'),
    branch('bookable',t('blocks.audience.outputs.result.allowed'),'time',None),
    call('time','calendar__room_time_allowed',room=t('params.room'),start_at=t(CMD+'start_at'),end_at=t(CMD+'end_at')),
    branch('open',t('blocks.time.outputs.result.allowed'),'occupied',None),
    read('occupied','cal_booking','id',[cond('room_id',room_id),cond('state','confirmed'),
        *overlap(t(CMD+'start_at'),t(CMD+'end_at'))],None),
    branch('free',absent('blocks.occupied.outputs.data'),'view',None),
    view(source='params.room')],
    responses={**{k:empty_result for k in ['visible_no','match_no','missing_yes','bookable_no','open_no','free_no']},
          'view':dict(include=True,value=result('view'))})
http('roomList',[
    session,branch('period',exists_param(CMD+'start_at'),'dates','items'),
    check('dates',cmp(CMD+'start_at','lt','datetime',t(CMD+'end_at')),CHECK),
    rows('items','cal_room',ROOM_FIELDS,[*OWNER,cond('capacity',t(CMD+'capacity_min'),'GE')],'id',1000),no_more(),
    loop('views',t('blocks.items.outputs.datas'),'calendar__room_candidate',dict(room=item,command=t('params.command')),'page'),
    page('roomList',selected('views'),building=t(CMD+'building'),capacity_min=t(CMD+'capacity_min'),
        **{k:optable(CMD+k) for k in ['equipment','start_at','end_at']})],result('page'))
def window_check(name,start_at,end_at,timezone,**kwargs):
    return call(name,'calendar__time_windows',input=dict(operation='window',timezone=timezone,start_at=start_at,
                    end_at=end_at,**kwargs))
availability=spec('RoomAvailability')
leaf('calendar__room_opening_hours',dict(room=ANY),obj(dict(hours=dict(type='array'))),[
    branch('enabled',t(R+'enabled','boolean_value'),None,None)],
    responses=dict(enabled_yes=dict(hours=t(R+'opening_hours')),enabled_no=dict(hours=[])),tx=None)
window_at='blocks.view.outputs.result.data.'
tz=t(CMD+'timezone')
s=t(window_at+'start_at')
e=t(window_at+'end_at')
def window_size(path):
    return check('size',cmp(path+'unavailable.length','le','integer',200),'RANGE_TOO_LARGE')
http('roomAvailability',[
    *room_acl(),window_check('view',t(CMD+'start'),t(CMD+'end'),tz,max_days=366),
    check('range',t(window_at+'end_at',p('datetime_diff',{'from':s,'unit':'seconds'}),
         p('compare',dict(type='integer',operator='le',value=93*86400+7200))),'RANGE_TOO_LARGE'),
    occupied(t(DATA+'id'),s,e),active_blocks(t(DATA+'id'),s,e),
    check('confirmed',cmp('blocks.bookings.outputs.datas.length','lt','integer',1000),'RANGE_TOO_LARGE'),
    check('blocked',cmp('blocks.blocks.outputs.datas.length','lt','integer',1000),'RANGE_TOO_LARGE'),
    call('hours','calendar__room_opening_hours',room=t('blocks.room.outputs.data')),
    window_check('window',s,e,t(DATA+'timezone'),weekly=t('blocks.hours.outputs.result.hours'),window_timezone=tz,
        blocked=t('blocks.blocks.outputs.datas'),busy=t('blocks.bookings.outputs.datas')),
    window_size(WINDOW),check('busy',cmp(WINDOW+'blocks.length','le','integer',200),'RANGE_TOO_LARGE')],
    dict(room_id=room_uuid,timezone=tz,blocks=t(WINDOW+'blocks'),unavailable=t(WINDOW+'unavailable')))

# Devices are room-owned. Only trusted heartbeats may establish online state.
D='cal_room_device'
DID=t(CMD+'device_id')
DEVICE_FIELDS='id public_id room_id device_key name kind platform software_version status last_seen_at row_version'
DVAL='params.entry.'
device_extra=['platform','software_version','last_seen_at']
for k in device_extra:
    leaf('calendar__room_device_'+k,dict(entry=ANY),extra,[
       branch('known',t(DVAL+k,'not_null'),None,None)],
       responses=dict(known_no=dict(extra={}),known_yes=dict(extra={k:t(DVAL+k)})),tx=None)
base_device=dict(id=t(DVAL+'public_id'),room_id=RID,version=t(DVAL+'row_version',NUMERIC),
      **{k:t(DVAL+k) for k in 'name device_key kind status'.split()})
leaf('calendar__room_device_view',dict(entry=ANY,room_id=UUID),DEVICE,[
    *[call(k,'calendar__room_device_'+k,entry=t('params.entry')) for k in device_extra],
    merge('view',base_device,*[t('blocks.'+k+'.outputs.result.extra') for k in device_extra])],result('view'),tx=None)
def registered(name,value,room,lock='share'):
    return read(name,D,DEVICE_FIELDS,[*OWNER,cond('room_id',room),cond('public_id',value)],lock)
leaf('calendar__room_device_public',dict(public_id=UUID,room=ANY),DEVICE,[
    registered('device',t('params.public_id'),room_id),exists('device',DENY),
    call('view','calendar__room_device_view',entry=t('blocks.device.outputs.data'),room_id=t(R+'public_id'))],result('view'))
leaf('calendar__room_device_status',dict(enabled=dict(anyOf=[BOOL,dict(type='null')]),current=dict(type='string')),obj(dict(status=dict(type='string'))),[
    branch('toggle',exists_param('params.enabled'),'enabled',None),
    branch('enabled',t('params.enabled'),None,None)],responses=dict(toggle_no=dict(status=t('params.current')),
       enabled_yes=dict(status='offline'),enabled_no=dict(status='disabled')),tx=None)
opt('calendar__room_device_status','enabled')
http('roomDeviceList',[*room_admin(),rows('items',D,DEVICE_FIELDS,[*OWNER,cond('room_id',t(DATA+'id'))],'id',1000),
    no_more(),loop('views',t('blocks.items.outputs.datas'),'calendar__room_device_view',
       dict(entry=item,room_id=room_uuid),'page'),
    page('roomDeviceList',t('blocks.views.outputs.results'),room_id=room_uuid)],result('page'))
for op in ['roomDeviceCreate','roomDeviceUpdate','roomDeviceDelete']:
    insert=op.endswith('Create')
    remove=op.endswith('Delete')
    public_id=NEW if insert else DID
    version=1 if insert else increment(CURRENT+'row_version')
    cmds=[*room_admin(),*first_change(op,room_uuid if insert else DID)]
    if not insert:cmds.extend([registered('current',DID,t(DATA+'id'),'update'),exists('current',DENY),cas(CURRENT+'row_version')])
    if remove:
        cmds.extend([delete('remove',D,recently_changed(CURRENT)),one('remove'),*signs(op,dict(id=DID,version=version)),
            stop(finish(dict(id=DID,version=version))),check('prior',eq(T+'id',DID),CONFLICT)])
        http(op,cmds,responses=dict(finish=dict(id=DID,version=version,replayed=False),
            prior=dict(id=DID,version=t(T+'version'),replayed=True)))
        continue
    fields={k:pick(CMD+k,None if insert else t(CURRENT+k)) for k in 'device_key name kind platform software_version'.split()}
    fields['status']=t('blocks.status.outputs.result.status')
    cmds.extend([read('duplicate',D,'id',[*OWNER,cond('device_key',fields['device_key']),
        *([] if insert else [cond('id',t(CURRENT+'id'),'NEQ')])]),none('duplicate'),
        call('status','calendar__room_device_status',enabled=pick(CMD+'enabled',None),
              current='offline' if insert else t(CURRENT+'status'))])
    if insert:cmds.extend([uid(),create('save',D,dict(tenant_id=TENANT,room_id=t(DATA+'id'),**fields))])
    else:cmds.extend([update('save',D,dict(updated_at=NOW,**fields),recently_changed(CURRENT)),one('save')])
    cmds.extend([*changed(op,public_id,version),stop(call('saved','calendar__room_device_public',public_id=public_id,
        room=t('blocks.room.outputs.data'))),call('prior','calendar__room_device_public',public_id=t(T+'id'),room=t('blocks.room.outputs.data'))])
    http(op,cmds,responses=replay_responses)

# Busy intervals. Route through an authorized primary calendar, check current
# collaboration switches on both sides and only then collect unlabelled facts.
save(ROOT/'contracts/calendar/db-read-calendar-busy-facts.json',dict(type='object',
    description='Current scoped member time and attendance facts without event or actor identifiers.',
    **{'x-database-function':'feishu_admin.read_calendar_busy_facts',
       'x-read-tables':'tenant member cal_occurrence cal_event cal_calendar cal_attendee cal_rsvp cal_response_rule cal_policy ct_directory_policy'.split()}))
identity=t('params.identity')
facts='blocks.facts.outputs.data.'
ST=t('subject.tenantId')
SM=t('subject.memberId')
def busy_route():
    return routine('facts','read_calendar_busy_subject',[t('params.identity.tenant_id'),t('params.identity.member_id')],
        'tenant_id member_id calendar_id')
subject=obj(dict(tenantId=ID,memberId=ID))
owner=dict(tenantId=t(facts+'tenant_id'),memberId=t(facts+'member_id'))
leaf('calendar__busy_actor',dict(identity=person),subject,[busy_route(),exists('facts',DENY)],owner)
leaf('calendar__busy_policy_actor',dict(identity=person,caller=BOOL),subject,[
    busy_route(),exists('facts',DENY),branch('caller',t('params.caller'),None,None)],
    responses=dict(caller_yes=dict(tenantId=TENANT,memberId=MEMBER),caller_no=owner))
leaf('calendar__busy_policy',{},ALLOWED,[
    call('contacts','contacts__files_collaboration_eligibility'),
    branch('allowed',t('blocks.contacts.outputs.result.allowed'),'policy',None),
    read('policy','cal_policy','external_allowed',[cond('tenant_id',ST)],None),
    branch('configured',t('blocks.policy.outputs.data','not_null'),None,None)],
    responses=dict(allowed_no=dict(allowed=False),configured_no=dict(allowed=True),
        configured_yes=dict(allowed=t('blocks.policy.outputs.data.external_allowed','boolean_value'))))
def participant_policy(name,caller):
    return delegate(call(name,'calendar__busy_policy'),'calendar__busy_policy_actor',dict(identity=identity,caller=caller))
B='params.busy.'
busy_schema=obj(dict(blocks=dict(type='array'),working_hours=dict(type='array'),busy_blocks=dict(type='array'),
        identity=person,unknown=BOOL))
unavailable=dict(blocks=[],working_hours=[],busy_blocks=[],identity=identity,unknown=True)
empty_busy=dict(include=False,value={})
def response_declined(response):
    return [branch(response+'_declined',eq(B+response,'declined'),None,response+'_left'),
            branch(response+'_left',eq(B+response,'left'),None,'kind')]
leaf('calendar__busy_interval',dict(busy=ANY),obj(dict(include=BOOL,value=ANY)),[
   branch('allowed',eq(B+'policy_allowed','1'),'busy',None),
   branch('busy',eq(B+'availability','busy'),'specific',None),
   branch('specific',t(B+'rsvp_override','not_null'),'rsvp_override_declined','series'),
   branch('series',t(B+'rule_override','not_null'),'rule_override_declined','participation_response_declined'),
   *response_declined('rsvp_override'),*response_declined('rule_override'),*response_declined('participation_response'),
   branch('kind',eq(B+'time_kind','timed'),None,'days'),
   window_check('days',t(B+'start_date'),t(B+'end_date'),t(B+'timezone'),max_days=366)],
   responses={**{k:empty_busy for k in ['allowed_no','busy_no',
        *[r+'_'+status+'_yes' for r in ['rsvp_override','rule_override','participation_response'] for status in ['declined','left']]]},
       'kind_yes':dict(include=True,value=dict(start_at=t(B+'start_at'),end_at=t(B+'end_at'))),
       'days':dict(include=True,value=dict(start_at=t('blocks.days.outputs.result.data.start_at'),
           end_at=t('blocks.days.outputs.result.data.end_at')))},tx=None)
def span_date(key,days):
    return t('params.'+key,p('datetime_normalize',days*86400),p('datetime_normalize',dict(timeZone='UTC',format='local_date')))
def working_hours(name,zone,weekly):
    return window_check(name,start,end,zone,weekly=weekly,busy=selected('spans'),window_timezone=t('params.timezone'))
def windows(name):
    prefix='blocks.'+name+'.outputs.result.data.'
    return dict(identity=identity,unknown=False,blocks=t(prefix+'blocks'),
        busy_blocks=t(prefix+'blocks'),working_hours=t(prefix+'working_hours'))
busy_input=dict(identity=person,**period,timezone=dict(type='string',minLength=1,maxLength=64),exclude_event_id=ID_NULL)
default_work=[dict(weekday=i,start='09:00',end='18:00') for i in range(1,6)]
leaf('calendar__busy_window',busy_input,busy_schema,[
    read('calendar','cal_calendar','id timezone',[cond('tenant_id',ST),cond('owner_member_id',SM),
        cond('kind','primary'),cond('archived_at',None,'ISNULL')],None),
    branch('active',t('blocks.calendar.outputs.data','not_null'),'preference',None),
    read('preference','cal_preference','timezone working_hours',[cond('viewer_tenant_id',ST),
        cond('viewer_member_id',SM)],None),
    routine('items','read_calendar_busy_facts',[span_date('start_at',-1),span_date('end_at',2),t('params.exclude_event_id')],
         'start_at end_at start_date end_date time_kind timezone availability policy_allowed participation_response rsvp_override rule_override',1000),
    no_more(),loop('spans',t('blocks.items.outputs.datas'),'calendar__busy_interval',dict(busy=item),'custom'),
    branch('custom',t('blocks.preference.outputs.data','not_null'),'work','defaults'),
    stop(working_hours('work',t('blocks.preference.outputs.data.timezone'),t('blocks.preference.outputs.data.working_hours'))),
    working_hours('defaults',t('blocks.calendar.outputs.data.timezone'),default_work)],
    responses=dict(active_no=unavailable,work=windows('work'),defaults=windows('defaults')))
optional_fields('calendar__busy_window','exclude_event_id')
leaf('calendar__busy_subject',busy_input,busy_schema,[
    busy_route(),branch('known',t('blocks.facts.outputs.data','not_null'),'local',None),
    branch('local',eq(facts+'tenant_id',TENANT),'window','caller'),
    participant_policy('caller',True),branch('outgoing',t('blocks.caller.outputs.result.allowed'),'owner',None),
    participant_policy('owner',False),branch('incoming',t('blocks.owner.outputs.result.allowed'),'window',None),
    delegate(call('window','calendar__busy_window',identity=identity,start_at=start,end_at=end,timezone=t('params.timezone'),
       exclude_event_id=optable('params.exclude_event_id')),'calendar__busy_actor',dict(identity=identity)),
    check('busy_count',cmp('blocks.window.outputs.result.blocks.length','le','integer',200),'RANGE_TOO_LARGE'),
    check('hours_count',cmp('blocks.window.outputs.result.working_hours.length','le','integer',200),'RANGE_TOO_LARGE')],
    responses={**{k:unavailable for k in ['known_no','incoming_no','outgoing_no']},
        'hours_count':values('window',busy_schema['properties'])})
opt('calendar__busy_subject','exclude_event_id')
def busy_group(name,zone,next_name):
    return loop(name,t(CMD+name),'calendar__busy_subject',dict(identity=item,start_at=t(CMD+'start_at'),
        end_at=t(CMD+'end_at'),timezone=zone),next_name,200)
def query_window(zone):
    return [session,check('range',t(CMD+'end_at',p('datetime_diff',{'from':t(CMD+'start_at')}),
         p('compare',dict(type='integer',operator='le',value=93*86400+7200))),'RANGE_TOO_LARGE'),
        window_check('valid',t(CMD+'start_at'),t(CMD+'end_at'),zone)]
leaf('calendar__busy_person',dict(view=busy_schema),spec('PersonBusy'),[
    branch('unknown',t('params.view.unknown'),None,None)],
    responses={k:dict(identity=t('params.view.identity'),state=v,working_hours=t('params.view.working_hours'),
        blocks=t('params.view.blocks')) for k,v in [('unknown_yes','unknown'),('unknown_no','known')]},tx=None)
http('freeBusyGet',[*query_window('UTC'),busy_group('people','UTC','views'),
    loop('views',t('blocks.people.outputs.results'),'calendar__busy_person',dict(view=item),'done',200),
    check('done',eq('blocks.views.outputs.results.length',t(CMD+'people.length')),CHECK)],
    dict(people=t('blocks.views.outputs.results')))
leaf('calendar__busy_conflict',dict(entries=dict(type='array',items=person,maxItems=1,minItems=1)),person,[
   check('valid',eq('params.entries.length',1),CHECK)],t('params.entries[0]'),tx=None)
leaf('calendar__busy_slot',dict(slot=ANY,optional=dict(type='array',items=person,maxItems=200)),spec('Slot'),[
    loop('conflicts',t('params.slot.conflicts'),'calendar__busy_conflict',dict(entries=t('params.optional',
         p('array_slice',[item,1]))),'done',200),
    check('done',eq('blocks.conflicts.outputs.results.length',t('params.slot.conflicts.length')),CHECK)],
    dict(start_at=t('params.slot.start_at'),end_at=t('params.slot.end_at'),optional_conflicts=t('blocks.conflicts.outputs.results'),
       all_required_known=True),tx=None)
leaf('calendar__busy_unknown',dict(entries=dict(type='array',items=person)),obj(dict(entries=dict(type='array',items=person))),[
    check('known',t('params.entries','not_null'),CHECK)],dict(entries=t('params.entries')),tx=None)
http('slotSuggest',[*query_window(tz),
    check('count',t(CMD+'required.length',p('integer_add',t(CMD+'optional.length')),p('compare',dict(type='integer',operator='le',value=200))),CHECK),
    busy_group('required',tz,'unknown'),call('unknown','calendar__busy_unknown',entries=t('blocks.required.outputs.results',
         filter_schema(unknown=dict(const=True)),p('array_map','/identity'))),
    branch('known',eq('blocks.unknown.outputs.result.entries.length',0),'optional',None),
    busy_group('optional',tz,'suggest'),
    call('suggest','calendar__time_windows',input=dict(operation='slots',timezone=tz,start_at=t(CMD+'start_at'),
         end_at=t(CMD+'end_at'),duration_minutes=t(CMD+'duration_minutes'),limit=20,step_minutes=15,
         required=t('blocks.required.outputs.results'),optional=t('blocks.optional.outputs.results'))),
    loop('slots',t('blocks.suggest.outputs.result.data.slots'),'calendar__busy_slot',dict(slot=item,optional=t(CMD+'optional')),'found',20),
    branch('found',eq('blocks.slots.outputs.results.length',0),None,None)],
    responses=dict(known_no=dict(items=[],unknown_required=t('blocks.unknown.outputs.result.entries'),reason='必选成员的忙闲信息不可见'),
        found_yes=dict(items=[],unknown_required=[],reason='窗口内没有可用时段'),
        found_no=dict(items=t('blocks.slots.outputs.results'),unknown_required=[],reason='')))


# The gate authenticates a single hardware certificate. DSL checks both the
# immutable device UUID and the currently registered key, in the tenant scope.
device_actor=obj(dict(tenantId=ID,deviceId=UUID,deviceKey=dict(type='string',minLength=1,maxLength=200),
    offlineSeconds=dict(type='integer',minimum=1,maximum=86400)))
job_kind='calendar.device_offline'
job_payload=obj(dict(device_id=UUID,seen_at=AT,due_at=AT,event_key=dict(type='string',minLength=1,maxLength=120)))
save(ROOT/'contracts/calendar/device-offline.job.json',job_payload)
save(ROOT/'jobs/calendar.device_offline.json',dict(schemaVersion=1,module='calendar',kind=job_kind,trigger='command',
   workerRole='default',inputContract='contracts/calendar/device-offline.job.json',retry=dict(maxAttempts=5),
   lease=dict(seconds=60,renewSeconds=20),budget=dict(timeoutMs=10000,maxSteps=100,maxItems=20),
   fragmentUuid='calendar__device_offline'))
leaf('platformjobs__calendar_device_queue',dict(payload=job_payload,tenant_id=ID),ALLOWED,[
    uid(),create('queue','platform_job',dict(tenant_id=t('params.tenant_id'),dedupe_key=t('params.payload.event_key'),
        source_event_id=t('params.payload.event_key'),kind=job_kind,available_at=t('params.payload.due_at'),
        payload=t('params.payload'),max_attempts=5))],dict(allowed=True))
SERVICE='SERVICE_FORBIDDEN'
DT=t('params.actor.tenantId')
key_provider=dict(template='calendar.device:{{params.actor.deviceId}}')
D_ROW='blocks.device.outputs.data.'
http('roomDeviceHeartbeat',[
    check('bound',eq(CMD+'device_id',t('params.actor.deviceId')),SERVICE),
    read('current',D,DEVICE_FIELDS,[cond('tenant_id',DT),cond('public_id',DID)],'update'),
    exists('current',SERVICE),check('registered',eq(CURRENT+'device_key',t('params.actor.deviceKey')),SERVICE),
    check('enabled',cmp(CURRENT+'status','ne','strict','disabled'),SERVICE),
    read('room','cal_room','public_id',[cond('tenant_id',DT),cond('id',t(CURRENT+'room_id'))],None),exists('room',SERVICE),
    read('seen','cal_inbox','request_hash',[cond('provider',key_provider),
        cond('event_key',t(CMD+'event_key')),cond('tenant_id',DT)],'update'),
    branch('repeat',t('blocks.seen.outputs.data','not_null'),'same','clock'),
    {**check('same',eq('blocks.seen.outputs.data.request_hash',digest('params.command')),CONFLICT),'nextBlock':'device'},
    clock(),uid(),create('receipt','cal_inbox',dict(tenant_id=DT,provider=key_provider,
        request_hash=digest('params.command'),event_key=t(CMD+'event_key'),processed_at=NOW,source_version=increment(CURRENT+'row_version'))),
    update('beat',D,dict(last_seen_at=NOW,software_version=t(CMD+'software_version'),status='online',updated_at=NOW),
        recently_changed(CURRENT)),one('beat'),
    call('job','platformjobs__calendar_device_queue',tenant_id=DT,payload=dict(device_id=DID,seen_at=NOW,
        due_at=t('blocks.clock.outputs.data.at',p('datetime_normalize',dict(offsetSeconds=t('params.actor.offlineSeconds'),precision='microsecond'))),
        event_key=dict(template='calendar.device:{{blocks.uuid.outputs.value}}'))),
    read('device',D,DEVICE_FIELDS,[cond('tenant_id',DT),cond('id',t(CURRENT+'id'))]),exists('device',SERVICE),
    call('view','calendar__room_device_view',entry=t('blocks.device.outputs.data'),room_id=t(DATA+'public_id'))],result('view'))
leaf('platformjobs__calendar_device_lease',dict(payload=job_payload),ALLOWED,[
   check('kind',eq('job.kind',job_kind),SERVICE),clock(),
   read('lease','platform_job','payload',[
        *OWNER,cond('kind',job_kind),cond('public_id',t('job.publicId')),cond('state','running'),
        cond('lease_owner',t('job.owner')),cond('lease_token',t('job.token')),cond('lease_until',NOW,'GT'),
        cond('source_event_id',t('params.payload.event_key')),cond('dedupe_key',t('params.payload.event_key'))],None),
   exists('lease',SERVICE),check('saved',t('blocks.lease.outputs.data.payload','canonical_json',p('digest','hex'),
        p('compare',dict(operator='eq',type='strict',value=digest('params.payload')))),SERVICE)],dict(allowed=True))
leaf('calendar__device_offline',dict(payload=job_payload),obj(dict(changed=BOOL)),[
   call('lease','platformjobs__calendar_device_lease',payload=t('params.payload')),clock(),
   check('due',cmp('blocks.clock.outputs.data.at','ge','datetime',t('params.payload.due_at')),CHECK),
   read('device',D,'id row_version last_seen_at',[*OWNER,cond('public_id',t('params.payload.device_id')),
        cond('status','online'),cond('last_seen_at',None,'NOTNULL')],'update'),
   branch('present',t('blocks.device.outputs.data','not_null'),'current',None),
   branch('current',cmp(D_ROW+'last_seen_at','eq','datetime',t('params.payload.seen_at')),'offline',None),
   update('offline',D,dict(status='offline',updated_at=NOW),recently_changed(D_ROW)),one('offline')],
   responses=dict(present_no=dict(changed=False),current_no=dict(changed=False),offline_one=dict(changed=True)),tx=ROOT_TX)

# Approval uses the same tenant → event → room lock order as event scheduling.
# Resolve identifiers before locking; recheck all relationships after locking.
BOOKING_FIELDS='id public_id room_id occurrence_id start_at end_at state schedule_version row_version failure_code'
OCC_FIELDS='id public_id event_id schedule_version state start_at end_at'
EVENT_FIELDS='id organizer_member_id state schedule_version'
BID=t(CMD+'booking_id')
P='blocks.pending.outputs.data.'
O='blocks.occurrence.outputs.data.'
E='blocks.event_row.outputs.data.'
BS='blocks.choice.outputs.result.'
PREVIEW='PREVIEW_STALE'
def notification(name,event,occ,recipient):
    return [uid(name+'_id'),create(name,'cal_notification',dict(tenant_id=TENANT,recipient_tenant_id=TENANT,
       recipient_member_id=recipient,event_id=event,occurrence_id=occ,event_key=t('blocks.'+name+'_id.outputs.value'),
       kind='booking'),t('blocks.'+name+'_id.outputs.value'))]
leaf('calendar__room_booking_projection',dict(room_id=UUID,occurrence_id=UUID,booking_id=UUID),spec('Booking'),[
    read('current','cal_booking',BOOKING_FIELDS,[*OWNER,cond('public_id',t('params.booking_id'))]),exists('current',CAS)],
    dict(id=t('params.booking_id'),room_id=RID,occurrence_id=t('params.occurrence_id'),
       state=t(CURRENT+'state'),reason=default(CURRENT+'failure_code',''),
       version=t(CURRENT+'row_version',NUMERIC),schedule_version=t(CURRENT+'schedule_version',NUMERIC)))
day=t('params.booking.start_at',p('datetime_normalize',dict(format='local_date',timeZone=t(R+'timezone'))))
leaf('calendar__room_booking_decision',dict(room=ANY,booking=ANY,decision=dict(enum=['approve','reject']),organizer=ID),
    obj(dict(state=dict(enum=['confirmed','rejected','conflict']),failure_code=dict(anyOf=[dict(type='string'),dict(type='null')]))),[
    branch('approve',eq('params.decision','approve'),'eligibility',None),
    call('eligibility','calendar__room_eligibility',room_id=t(R+'public_id'),actor_member_id=t('params.organizer'),
       start_at=t('params.booking.start_at'),end_at=t('params.booking.end_at')),
    check('allowed',t('blocks.eligibility.outputs.result.allowed'),ABSENT),
    read('day','cal_room_day_lock','id',[*OWNER,cond('room_id',room_id),cond('local_date',day)],'update'),
    branch('locked',t('blocks.day.outputs.data','not_null'),'competing','uuid'),
    uid(),create('acquire','cal_room_day_lock',dict(tenant_id=TENANT,room_id=room_id,local_date=day)),
    read('competing','cal_booking','id',[*OWNER,cond('room_id',room_id),cond('state','confirmed'),
        *overlap(t('params.booking.start_at'),t('params.booking.end_at'))],'update'),
    branch('free',absent('blocks.competing.outputs.data'),None,None)],
    responses=dict(approve_no=dict(state='rejected',failure_code='REJECTED'),free_no=dict(state='conflict',failure_code='ROOM_CONFLICT'),
        free_yes=dict(state='confirmed',failure_code=None)))
op='bookingApprovalDecide'
approval_receipt=dict(id=BID,version=increment(P+'row_version'))
http(op,[lock,session,mfa,
    read('target','cal_booking','occurrence_id room_id',[*OWNER,cond('public_id',BID)],None),exists('target',DENY),
    read('reference','cal_occurrence','event_id',[*OWNER,cond('id',t('blocks.target.outputs.data.occurrence_id'))],None),exists('reference',DENY),
    read('event_row','cal_event',EVENT_FIELDS,[*OWNER,cond('id',t('blocks.reference.outputs.data.event_id'))],'update'),exists('event_row',CAS),
    read('occurrence','cal_occurrence',OCC_FIELDS,[*OWNER,cond('id',t('blocks.target.outputs.data.occurrence_id')),
        cond('event_id',t(E+'id'))],'update'),exists('occurrence',CAS),
    read('room','cal_room',ROOM_FIELDS,[*OWNER,cond('id',t('blocks.target.outputs.data.room_id'))],'update'),exists('room',ABSENT),
    call('admin','calendar__room_manager',room_id=t(DATA+'id'),delegate=True),check('permitted',t('blocks.admin.outputs.result.allowed'),DENY),
    claim(op,BID),replay('view'),clock(),
    read('pending','cal_booking',BOOKING_FIELDS,[*OWNER,cond('public_id',BID),cond('room_id',t(DATA+'id')),
        cond('occurrence_id',t(O+'id')),cond('state','pending_approval')],'update'),exists('pending',CAS),
    cas(P+'row_version'),check('live_event',eq(E+'state','active'),CAS),check('live_occurrence',eq(O+'state','active'),CAS),
    check('same_event',eq(E+'schedule_version',t(P+'schedule_version')),CAS),
    check('same_schedule',eq(O+'schedule_version',t(P+'schedule_version')),CAS),
    check('start',cmp(O+'start_at','eq','datetime',t(P+'start_at')),CAS),
    check('end',cmp(O+'end_at','eq','datetime',t(P+'end_at')),CAS),
    call('choice','calendar__room_booking_decision',room=t('blocks.room.outputs.data'),booking=t('blocks.pending.outputs.data'),
         organizer=t(E+'organizer_member_id'),decision=t(CMD+'decision')),
    update('save','cal_booking',dict(state=t(BS+'state'),failure_code=t(BS+'failure_code'),decided_at=NOW,
        approval_actor_tenant_id=TENANT,approval_actor_member_id=MEMBER,approval_decided_at=NOW,updated_at=NOW),recently_changed(P)),
    one('save'),*notification('notify',t(E+'id'),t(O+'id'),t(E+'organizer_member_id')),
    call('audit','audit__record_calendar_change',action=op,id=BID,
        changes=dict(**approval_receipt,decision=t(CMD+'decision'),reason=t(CMD+'reason'),state=t(BS+'state'))),
    call('event','platformjobs__emit_management',event='calendar.booking.changed',kind=op,id=BID,
        payload=dict(**approval_receipt,state=t(BS+'state'))),finish(approval_receipt),
    call('view','calendar__room_booking_projection',booking_id=BID,room_id=t(DATA+'public_id'),occurrence_id=t(O+'public_id'))],result('view'))

# A preview binds exactly the selected room version and current intersecting
# confirmed reservations. Its output contains only the public booking key,
# interval and version, never the event or organizer.
preview_fields='id public_id room_id request impact digest expires_at applied_at row_version'
disable='cal_change_preview'
PV='blocks.preview.outputs.data.'
def preview_read(name,value,lock='share'):
    return read(name,disable,preview_fields,[*OWNER,cond('public_id',value),cond('actor_tenant_id',TENANT),
        cond('actor_member_id',MEMBER),cond('kind','disable_room'),cond('room_id',t(DATA+'id'))],lock)
def impacted(room,start,end):
    return rows('impacted','cal_booking',BOOKING_FIELDS,[*OWNER,cond('room_id',room),cond('state','confirmed'),*overlap(start,end)])
def render_impact():
    return loop('impact',t('blocks.impacted.outputs.datas'),'calendar__room_disable_item',dict(booking=item),'snapshot',200)
leaf('calendar__room_disable_item',dict(booking=ANY),spec('PreviewImpact'),[
    check('confirmed',eq('params.booking.state','confirmed'),PREVIEW)],dict(original_key=t('params.booking.public_id'),
        action='invalidate',summary=dict(template='{{params.booking.start_at}} / {{params.booking.end_at}}'),
        version=t('params.booking.row_version',NUMERIC)),tx=None)
leaf('calendar__room_disable_digest',dict(command=ANY,version=NUM,impact=dict(type='array')),obj(dict(digest=HASH)),[
    check('present',t('params.command','not_null'),CHECK)],dict(digest=digest('params')),tx=None)
def impact_digest(command):
    return call('snapshot','calendar__room_disable_digest',command=command,version=t(DATA+'row_version',NUMERIC),impact=t('blocks.impact.outputs.results'))
def preview_view(name,value):
    return call(name,'calendar__room_preview_view',room_id=t(DATA+'id'),public_id=value)
leaf('calendar__room_preview_view',dict(room_id=ID,public_id=UUID),spec('Preview'),[
    read('preview',disable,preview_fields,[*OWNER,cond('public_id',t('params.public_id')),cond('actor_member_id',MEMBER),
        cond('actor_tenant_id',TENANT),cond('room_id',RID),cond('kind','disable_room')]),exists('preview',PREVIEW)],
    dict(id=t(PV+'public_id'),impact=t(PV+'impact'),digest=t(PV+'digest'),expires_at=t(PV+'expires_at'),warnings=[]))
op='roomDisablePreview'
http(op,[*room_admin(),*first_change(op,room_uuid),cas(DATA+'row_version'),
   check('dates',cmp(CMD+'start_at','lt','datetime',t(CMD+'end_at')),'INVALID_TIME'),
   impacted(t(DATA+'id'),t(CMD+'start_at'),t(CMD+'end_at')),
   check('bounded',cmp('blocks.impacted.outputs.datas.length','le','integer',200),CHECK),
   render_impact(),impact_digest(t('params.command')),uid(),
   create('save',disable,dict(tenant_id=TENANT,actor_tenant_id=TENANT,actor_member_id=MEMBER,
      kind='disable_room',room_id=t(DATA+'id'),request=t('params.command'),impact=t('blocks.impact.outputs.results'),
      digest=t('blocks.snapshot.outputs.result.digest'),expires_at=t('blocks.clock.outputs.data.at',
         p('datetime_normalize',dict(offsetSeconds=300,precision='microsecond'))))),
   *changed(op,NEW,1),stop(preview_view('saved',NEW)),preview_view('prior',t(T+'id'))],responses=replay_responses)
leaf('calendar__room_disable_cancel',dict(booking=ANY,at=AT),ALLOWED,[
    read('pending','cal_booking',BOOKING_FIELDS,[*OWNER,cond('id',t('params.booking.id')),
         cond('row_version',t('params.booking.row_version')),cond('state','confirmed')],'update'),exists('pending',PREVIEW),
    read('occurrence','cal_occurrence','id event_id',[*OWNER,cond('id',t(P+'occurrence_id'))],None),exists('occurrence',PREVIEW),
    read('event_row','cal_event','id organizer_member_id',[*OWNER,cond('id',t(O+'event_id'))],None),exists('event_row',PREVIEW),
    update('save','cal_booking',dict(state='invalidated',failure_code='ROOM_DISABLED',decided_at=t('params.at'),
        updated_at=t('params.at')),recently_changed(P)),one('save',PREVIEW),
    *notification('notify',t(E+'id'),t(O+'id'),t(E+'organizer_member_id'))],dict(allowed=True))
op='roomDisableApply'
applied=dict(id=room_uuid,version=increment(DATA+'row_version'))
http(op,[*room_admin(),*first_change(op,room_uuid),cas(DATA+'row_version'),
    preview_read('preview',t(CMD+'preview_id'),'update'),exists('preview',PREVIEW),
    check('unused',eq(PV+'applied_at',None),PREVIEW),
    check('fresh',cmp(PV+'expires_at','gt','datetime',NOW),PREVIEW),
    check('expected',eq(PV+'digest',t(CMD+'digest')),PREVIEW),
    impacted(t(DATA+'id'),t(PV+'request.start_at'),t(PV+'request.end_at')),
    check('bounded',cmp('blocks.impacted.outputs.datas.length','le','integer',200),PREVIEW),
    render_impact(),impact_digest(t(PV+'request')),check('unchanged',eq('blocks.snapshot.outputs.result.digest',t(PV+'digest')),PREVIEW),
    uid(),create('block','cal_room_block',dict(tenant_id=TENANT,room_id=t(DATA+'id'),start_at=t(PV+'request.start_at'),
        end_at=t(PV+'request.end_at'),reason=t(PV+'request.reason'))),
    loop('cancel',t('blocks.impacted.outputs.datas'),'calendar__room_disable_cancel',dict(booking=item,at=NOW),'mark',200),
    update('mark',disable,dict(applied_at=NOW,updated_at=NOW),recently_changed(PV)),one('mark',PREVIEW),
    update('save','cal_room',dict(updated_at=NOW),recently_changed(DATA)),one('save'),*signs(op,applied),
    stop(finish(applied)),check('prior',eq(T+'id',room_uuid),CONFLICT)],
    responses=dict(finish=dict(**applied,replayed=False),prior=dict(id=room_uuid,version=t(T+'version'),replayed=True)))

