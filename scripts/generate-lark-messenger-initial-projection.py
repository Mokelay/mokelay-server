"""Generate the same-tenant first membership projection as a candidate overlay.
The durable source/participant checks and cross-tenant path remain unchanged.
An explicit destination outside the live release is required.
"""
from pathlib import Path
import json

server=Path(__file__).resolve().parents[1]
source=server/'server/assets/lark/apis/fragment'
candidate={}
def read(name):return json.loads((source/f'messenger__{name}.json').read_text())
def save(data):candidate['apis/fragment/'+data['uuid']+'.json']=(json.dumps(data,ensure_ascii=False,indent=2)+'\n').encode()
def obj(**props):
    return dict(type='object',properties=props,required=list(props),additionalProperties=False)
def ref(path,*processors):
    return dict(template='{{'+path+'}}',**(dict(processors=list(processors)) if processors else {}))
def fn(processor,param):return dict(processor=processor,param=param)
def eq(value,operator='eq'):return fn('compare',dict(operator=operator,type='strict',value=value))
def block(name,kind,inputs,next_,output=None):return dict(uuid=name,functionName=kind,inputs=inputs,outputs=[output] if output else [],nextBlock=next_)
def branch(name,value,yes,no):
    nodes=[dict(uuid=name+'_'+label,value=key,nextBlock=dest)for label,key,dest in [('yes',True,yes),('no',False,no)]]
    return dict(uuid=name,type='controller',functionName='if_controller',inputs=dict(value=value),nodes=nodes)
def count(name,of,expect,next_):
    return block(name,'assert',dict(condition=ref('blocks.'+of+'.outputs.affected',eq(expect)),code='VERSION_CONFLICT'),next_)
def insert(name,table,rows,next_):
    return block(name,'create',dict(datasource='Lark',table='feishu_admin.msg_account_'+table,rows=rows),next_,'affected')
def b(name,*rest):return ref('blocks.'+name.replace('.','.outputs.',1),*rest)

# A compact prepared row has no side effects. When the entire view is new,
# one ordered IN query proves that individual sync locks are unnecessary.
# For mixed snapshots keep the individual lock in ascending member_id order.
source_projection=read('project_membership')
parts={x['uuid']:x for x in source_projection['blocks']}
def reuse(name,next_):return dict(parts[name],nextBlock=next_)
def prepared(new):
    seq='1' if new else b('sync.data.next_discovery_seq')
    event=dict(parts['event']['inputs']['fields'],discovery_seq=seq,expires_at=ref('params.expires'))
    projection=parts['insert_projection']['inputs']['fields']
    seed=parts['ensure_sync']['inputs']['fields'] if new else None
    return dict(event=event,projection=projection,seed=seed)
schema=obj(**source_projection['inputSchema']['properties'],existing=dict(type='boolean'),expires=dict(type='string'))
row='messenger__initial_projection_row'
save(dict(schemaVersion=2,module='messenger',uuid=row,fragment=True,params=list(schema['properties']),
          inputSchema=schema,resultSchema=obj(event=dict(type='object'),projection=dict(type='object'),seed=dict(type=['object','null'])),
          blocks=[
              dict(uuid='starter',nextBlock='event_uuid'),
              reuse('event_uuid','projection_uuid'),
              reuse('projection_uuid','existing'),
              branch('existing',ref('params.existing'),'sync','sync_uuid'),
              reuse('sync','locked'),
              branch('locked',b('sync.data','not_null'),None,'sync_uuid'),
              reuse('sync_uuid',None),
          ],responses=dict(locked_yes=prepared(False),sync_uuid=prepared(True))))


scope=read('initial_projection_local')
scope['blocks']=scope['blocks'][:next(i for i,x in enumerate(scope['blocks']) if x['uuid']=='events_exact')+1]
scope['blocks'][-1]['nextBlock']='before'
keys=[dict(group=False,fieldName='identity_tenant_id',conditionType='EQ',fieldValue=ref('identity.tenantId')),
      dict(group=False,fieldName='member_id',conditionType='IN',fieldValue=ref('params.projections',fn('array_map','/participant/member_id')))]
table=dict(datasource='Lark',table='feishu_admin.msg_account_sync_state',conditions=keys)
size=ref('params.projections.length')
ordered=ref('params.projections',fn('array_sort',dict(keys=[dict(pointer='/participant/member_id',type='integer')])))
rows='blocks.rows.outputs.results'
fresh=fn('array_filter',dict(type='object',required=['seed'],properties=dict(seed=dict(type='object'))))
# New rows insert at 1. All locked rows (new and previously allocated) advance
# exactly once in the same statement, without BIGINT conversion through JS.
# Missing rows are not gap-locked at READ COMMITTED. If a concurrent
# conversation has just initialized one of them, roll back *only* this INSERT
# and recompute with the single-member upsert/lock path for this partition.
seed='messenger__initial_projection_seed'
save(dict(schemaVersion=2,module='messenger',uuid=seed,fragment=True,params=['seeds'],
          transaction=dict(datasource='Lark',isolationLevel='read committed',retries=0,mode='savepoint'),
          inputSchema=obj(seeds=dict(type='array',minItems=1,maxItems=1000,items=obj(
            public_id=dict(type='string',format='uuid'),identity_tenant_id=dict(type='string'),
            member_id=dict(type='string'),next_discovery_seq=dict(const='1')))),
          resultSchema=obj(created=dict(type='boolean')),response=dict(created=True),
          blocks=[dict(uuid='starter',nextBlock='insert'),
                  insert('insert','sync_state',ref('params.seeds'),'matched'),
                  count('matched','insert',ref('params.seeds.length'),None)]))
fallback=dict(uuid='fallback',type='controller',functionName='for_each_controller',inputs=dict(
        items=ordered,fragmentUuid='messenger__project_membership',maxItems=1000,
        params=dict(participant=ref('iteration.item.participant'),event=ref('iteration.item.event'),
                    conversation=b('conversation.data'))),
        nodes=[dict(uuid='fallback_done',value='done',nextBlock=None)])
scope['blocks']+=[
    block('before','list',dict(**table,fields=['member_id'],orderBy=[dict(fieldName='member_id',direction='ASC')],limit=1000),'clock','datas'),
    reuse('clock','rows'),
    dict(uuid='rows',type='controller',functionName='for_each_controller',inputs=dict(
        items=ordered,fragmentUuid=row,maxItems=1000,
        params=dict(participant=ref('iteration.item.participant'),event=ref('iteration.item.event'),
                    conversation=b('conversation.data'),existing=b('before.datas.length',eq(0,'ne')),
                    expires=b('clock.value',fn('datetime_normalize',604800)))),
        nodes=[dict(uuid='rows_done',value='done',nextBlock='missing')]),
    branch('missing',b('before.datas.length',eq(size)),'advance','seeds'),
    dict(block('seeds','executeFragment',dict(fragmentUuid=seed,
         params=dict(seeds=ref(rows,fresh,fn('array_map','/seed')))),'advance','result'),errorNextBlock='race'),
    block('race','assert',dict(condition=ref('error.code',eq('BLOCK_DUPLICATE_RECORD')),code='VERSION_CONFLICT'),'fallback'),
    fallback,
    block('advance','update',dict(**table,fields=dict(updated_at=b('clock.value')),
        increments=dict(next_discovery_seq='1',row_version='1')),'advanced','affected'),
    count('advanced','advance',size,'append'),
    insert('append','event',ref(rows,fn('array_map','/event')),'appended'),
    count('appended','append',size,'publish'),
    insert('publish','conversation',ref(rows,fn('array_map','/projection')),'published'),
    count('published','publish',size,None)
]
save(scope)


if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output',required=True,type=Path,help='Separate candidate root')
    root=parser.parse_args().output.resolve()
    if root.is_relative_to(source.parents[1].resolve()):parser.error('Use an isolated candidate directory')
    for filename,content in candidate.items():
        file=root/filename
        file.parent.mkdir(exist_ok=True,parents=True)
        file.write_bytes(content)

