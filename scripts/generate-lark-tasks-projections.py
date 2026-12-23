"""Authorization first. Read the same Tasks candidates for statistics and the calendar projection."""
import json
import os
from pathlib import Path
from messenger_dsl import DB,ROOT,ROOT_TX,UUID,branch,call,check,clock,eq,graph,leaf,node,obj,original,p,result,save,t

design=Path(os.getenv('LARK_SPEC_ROOT',Path(__file__).resolve().parents[4]/'mokelay-lark-workspace'))/'design'
ops={x['operationId']:x for x in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if x['module']=='tasks'}
spec=json.loads((design/'tasks/tech-doc/api/openapi.json').read_text())['components']['schemas']
date=dict(type='string',format='date')
zone=dict(type='string',maxLength=64)
boolean=dict(type='boolean')
string=dict(type='string')
num=dict(type='integer',minimum=0)
any_obj=dict(type='object')
items=dict(type='array',items=any_obj,maxItems=1000)
nothing=dict(value=None)
wrapped=obj(dict(value=dict(anyOf=[dict(type='null'),any_obj])))
Q='params.query.'
opt=lambda v=None:p('default_value',[v,'missing'])
at=t('blocks.clock.outputs.data.at')
cmp=lambda op,v,kind='strict':p('compare',dict(operator=op,value=v,type=kind))
local=lambda tz:p('datetime_normalize',dict(format='local_date',timeZone=tz))
match_obj=p('array_filter',dict(type='object'))
selected=lambda name:t('blocks.'+name+'.outputs.results',p('array_map','/value'),match_obj)
visible=t('blocks.access.outputs.result.value','not_null')


def expand(s):
    if isinstance(s,list):return [expand(x) for x in s]
    if not isinstance(s,dict):return s
    if '$ref' in s:return expand(spec[s['$ref'].split('/')[-1]])
    if s.get('nullable') is True:
        return dict(anyOf=[expand({k:v for k,v in s.items() if k!='nullable'}),dict(type='null')])
    return {k:expand(v) for k,v in s.items() if k not in ('example','description','default')}


def each(name,array,fn,params,after):
    return dict(uuid=name,type='controller',functionName='for_each_controller',inputs=dict(items=array,maxItems=1000,
        fragmentUuid='tasks__'+fn,params=params),nodes=[dict(uuid=name+'_done',value='done',nextBlock=after)])


def endpoint(op,query,defaults,output,extra,candidate,final):
    row=ops[op]
    name=Path(row['targetAssetFile']).stem
    slug=name.removeprefix('tasks_')
    target='tasks__'+slug
    fields=[]
    for key in query['properties']:
        procs=[opt(defaults[key])] if key in defaults else []
        if key=='include_completed':procs.append('boolean_value')
        if key=='limit':procs.append(p('integer_add',0))
        fields.append(dict(key=key,processors=procs) if procs else dict(key=key))
    request=obj(dict(header=obj({}),query=query,body=obj({})))
    response=expand(spec[output])
    api=dict(schemaVersion=2,module='tasks',uuid=row['reservedDslUuid'],alias=op,method='GET',request=dict(header=[],query=fields,body=[]),
        inputSchema=request,resultSchema=response,blocks=graph([call('command',target,query=t('request.query'))]),response=result('command'))
    save(ROOT/'apis'/(name+'.json'),api)
    for suffix,s in [('request',request),('response',response)]:
        save(ROOT/'contracts/tasks'/(slug+'.'+suffix+'.json'),s)
    candidates=[x for x in original('tasks__task_list')['blocks'] if x['uuid'].startswith('candidates')]
    nodes=[call('session','tasks__session'),clock(),*extra,*candidates,
        each('select',t('blocks.candidates.outputs.datas'),candidate,
            dict(query=t('params.query'),task_id=t('iteration.item.public_id'),at=at),'project'),final]
    leaf(target,dict(query=query),response,nodes,result('project'),tx=ROOT_TX)


def access(body):
    return call('access','tasks__task_candidate',body=body,at=t('params.at'),recover=False,task_id=t('params.task_id'))


def params(query):
    return dict(query=query,task_id=UUID,at=dict(type='string',format='date-time'))


# Date intervals include the due date. Timed endpoints are instants, projected
# to civil days in the viewer's timezone before comparing against [start,end).
overlay=obj(dict(start=date,end=date,timezone=zone,category=dict(type='string',enum=['mine','all']),
    include_completed=boolean,limit=dict(type='integer',minimum=1,maximum=100),cursor=dict(type='string',maxLength=2048)))
base='blocks.access.outputs.result.value.'
item=base+'value.'
schedule=item+'schedule.'
route={'template':'/tasks/task/{{'+item+'id}}'}
accepted=dict(value=dict(acl=t(base+'acl'),value=dict(**{k:t(item+k) for k in ['id','title','state','schedule','version']},
         route=route,read_only=True)))
tz=t(Q+'timezone')
lower=t(Q+'start')
upper=t(Q+'end')
leaf('tasks__overlay_candidate',params(overlay),wrapped,[
    access(dict(category=t(Q+'category'),status='all')),
    branch('live',visible,'all',None),
    branch('all',t(Q+'include_completed'),'scheduled','open'),
    branch('open',eq(item+'state','open'),'scheduled',None),
    branch('scheduled',eq(schedule+'kind','date'),'due_date','timed'),
    branch('due_date',t(schedule+'due_date',cmp('ge',lower)),'start_date',None),
    branch('start_date',t(schedule+'start_date',opt(t(schedule+'due_date')),cmp('lt',upper)),None,None),
    branch('timed',eq(schedule+'kind','time'),'due',None),
    branch('due',t(schedule+'due_at',local(tz),cmp('ge',lower)),'start',None),
    branch('start',t(schedule+'start_at',opt(t(schedule+'due_at')),local(tz),cmp('lt',upper)),None,None)],
    responses={**{k:nothing for k in ['live_no','open_no','due_date_no','start_date_no','timed_no','due_no','start_no']},
        'start_date_yes':accepted,'start_yes':accepted})
window=[check('ordered',t(Q+'start',cmp('lt',upper)),'VALIDATION'),
    check('timezone',t(Q+'timezone','timezone_check','not_null'),'VALIDATION'),
    check('bounded',dict(template='{{params.query.end}}T00:00:00Z',processors=[
        p('datetime_diff',dict(unit='days',**{'from':{'template':'{{params.query.start}}T00:00:00Z'}})),cmp('le',93,'integer')]),'RANGE_TOO_LARGE')]
endpoint('taskOverlayGet',overlay,dict(limit=30,cursor='',category='mine',include_completed=False),
    'CalendarTaskCalendarItemPage',window,'overlay_candidate',
    call('project','tasks__command_page',scope='taskOverlayGet',filters={k:t(Q+k) for k in overlay['properties'] if k!='cursor'},
         cursor=t(Q+'cursor'),items=selected('select')))


stats_query=dict(type='object',properties={'list_id':UUID,'status':dict(type='string',enum=['all','open','completed','overdue']),
    'from':date,'to':date},additionalProperties=False,required=['status'])
def maybe(key):
    return t(Q+key,opt())
facts=dict(id=t(item+'id'),version=t(item+'version'),acl=t(base+'acl'),state=t(item+'state'),
    people=t(item+'assignees',p('array_map','/identity')))
no_due=dict(value=dict(**facts,overdue=False))
leaf('tasks__statistics_candidate',params(stats_query),wrapped,[
    access(dict(status=t(Q+'status'),list_id=maybe('list_id'),due_from=maybe('from'),due_to=maybe('to'))),
    branch('live',visible,'completed',None),
    branch('completed',eq(item+'state','completed'),None,'timed'),
    branch('timed',eq(schedule+'kind','time'),None,'date'),
    branch('date',eq(schedule+'kind','date'),None,None)],
    responses=dict(live_no=nothing,
        completed_yes=dict(value=dict(**facts,overdue=False,day=t(item+'completed_at',local(t(schedule+'timezone'))))),
        timed_yes=dict(value=dict(**facts,overdue=t(schedule+'due_at',cmp('lt',t('params.at'),'datetime')))),
        date_yes=dict(value=dict(**facts,overdue=t(schedule+'due_date',cmp('lt',t('params.at',local(t(schedule+'timezone'))))))),
        date_no=no_due))
valid=check('actor',t('identity.memberId','not_null'))
leaf('tasks__statistics_assignee',dict(bucket=any_obj),obj(dict(identity=expand(spec['Identity']),count=num)),[valid],
    dict(identity=t('params.bucket.value'),count=t('params.bucket.count')),tx=None)
leaf('tasks__statistics_day',dict(bucket=any_obj),obj(dict(day=date,completed=num)),[valid],
    dict(day=t('params.bucket.value'),completed=t('params.bucket.count')),tx=None)
drilldown=dict(sort='custom',group_by='custom',layout='list',field_ids=[],status=t(Q+'status'))
leaf('tasks__statistics_filter',dict(query=stats_query),obj(dict(value=expand(spec['ViewConfig']))),[
    branch('list',t(Q+'list_id',opt(),'not_null'),None,None)],
    responses=dict(list_yes=dict(value=dict(**drilldown,list_id=t(Q+'list_id'))),list_no=dict(value=drilldown)),tx=None)

def filt(**kv):
    return p('array_filter',dict(properties={k:dict(const=v) for k,v in kv.items()},required=list(kv)))


leaf('tasks__statistics_counts',dict(rows=items,completed=items,late=items,bucket=items),
    obj(dict(total=num,completed=num,overdue=num,completion_rate=dict(anyOf=[dict(type='number'),dict(type='null')]))),[
    branch('empty',eq('params.rows.length',0),None,'completed'),
    branch('completed',eq('params.completed.length',0),None,None)],
    responses=dict(empty_yes=dict(total=0,completed=0,overdue=0,completion_rate=None),
         **{k:dict(total=t('params.rows.length'),completed=t('params.completed.length'),overdue=t('params.late.length'),
                   completion_rate=0 if k=='completed_yes' else t('params.bucket[0].ratio')) for k in ['completed_yes','completed_no']}),tx=None)
completed=filt(state='completed')
counts={k:t('blocks.counts.outputs.result.'+k) for k in ['total','completed','overdue','completion_rate']}
ordered=p('array_sort',dict(keys=[dict(pointer='/value',type='string',direction='asc')]))
leaf('tasks__statistics_project',dict(query=stats_query,rows=items),expand(spec['Statistics']),[
    call('counts','tasks__statistics_counts',rows=t('params.rows'),completed=t('params.rows',completed),
         late=t('params.rows',filt(overdue=True)),bucket=t('params.rows',p('array_map','/state'),'array_histogram',filt(value='completed'))),
    call('filter','tasks__statistics_filter',query=t('params.query')),
    each('people',t('params.rows',p('array_map','/people'),'array_flatten','array_histogram'),
         'statistics_assignee',dict(bucket=t('iteration.item')),'days'),
    each('days',t('params.rows',completed,p('array_map','/day'),'array_histogram',ordered),
         'statistics_day',dict(bucket=t('iteration.item')),'people_limit'),
    check('people_limit',t('blocks.people.outputs.results.length',cmp('le',100,'integer')),'VALIDATION'),
    check('trend_limit',t('blocks.days.outputs.results.length',cmp('le',100,'integer')),'VALIDATION')],
    dict(**counts,assignees=t('blocks.people.outputs.results'),trend=t('blocks.days.outputs.results'),
         drilldown_filter=t('blocks.filter.outputs.result.value'),snapshot_version=t('params','canonical_json',p('digest','hex'))),tx=None)
endpoint('statisticsGet',stats_query,dict(status='all'),'Statistics',[
    branch('dates',t(Q+'from',opt(),'not_null'),'until','candidates'),
    branch('until',t(Q+'to',opt(),'not_null'),'ordered','candidates'),
    check('ordered',t(Q+'from',cmp('le',t(Q+'to'))),'VALIDATION')],
    'statistics_candidate',call('project','tasks__statistics_project',query=t('params.query'),rows=selected('select')))

