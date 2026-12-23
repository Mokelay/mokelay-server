"""Regenerate Docs content commands, without publishing."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
assets = root / 'server/assets/lark'
frags = assets / 'apis/fragment'
schemas = assets / 'contracts/docs'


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
missing = 'RESOURCE_UNAVAILABLE'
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
        fn = 'docs__' + fn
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
                inputs=dict(items=items, fragmentUuid='docs__'+fragment, params=params, maxItems=limit),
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


def fragment(name, inputs, outputs, nodes, response=None, responses=None, transaction=tx, module='docs'):
    uid = module + '__' + name
    item = dict(schemaVersion=2, module=module, uuid=uid, fragment=True,
                params=[dict(key=k) if k not in inputs.get('required',[]) or isinstance(inputs['properties'][k].get('type'),list) else k for k in inputs['properties']], inputSchema=inputs, resultSchema=outputs,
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



# Yjs updateV1 of an empty document (zero structs, empty DeleteSet), and
# its independent empty state vector. Keep the persisted columns binary.
def fromhex(value):
    return dict(template=value,processors=[proc('binary_codec',{'from':'hex','to':'bytes'})])


target=dict(tenant_id=ident,resource_id=ident)
binding=dict(tenant_id=p('tenant_id'),resource_id=p('resource_id'))
saved=obj(dict(saved=boolean))
done=dict(saved=True)
any_object=dict(type='object')
def binary(expr):
    return {**expr,'processors':[proc('binary_codec',{'from':'base64','to':'bytes','maxBytes':16777216})]}


def encoded(expr):
    return {**expr,'processors':[proc('binary_codec',{'from':'bytes','to':'base64','maxBytes':16777216})]}


fragment('content_reencode',obj(dict(document=any_object,mapping=dict(type='array'))),any_object,[],
    p('document',proc('crdt_reset',dict(regenerate=True,mapping=p('mapping')))),transaction=None)
for copy in [False,True]:
    snapshot='state_data state_vector render_json body_bytes block_count'
    args=dict(**target,**(dict(source_resource_id=ident) if copy else {}))
    data={k:(binary(b('copy.result.'+k)) if k in ['state_data','state_vector'] else b('copy.result.'+k)) for k in snapshot.split()} if copy else dict(
        state_data=fromhex('0000'),state_vector=fromhex('00'),render_json=dict(schema_version=1,blocks=[]),block_count=0,body_bytes=32)
    fragment('content_copy' if copy else 'content_initialize',obj(args),saved,[
        *([read('source','doc_content',snapshot,dict(tenant_id=p('tenant_id'),resource_id=p('source_resource_id')),'share'),
           exists('source','FORBIDDEN'),
           call('references','copy_references',dict(source_id=p('source_resource_id'),target_id=p('resource_id'))),
           call('copy','content_reencode',dict(document=b('source.data.render_json'),mapping=b('references.result.mapping')))] if copy else []),
        random(),create('save','doc_content',dict(**binding,**data,public_id=b('uuid.value'),epoch='1',head_seq='0'))
    ],done)


import os
design=Path(os.getenv('LARK_SPEC_ROOT',root.parents[2]/'mokelay-lark-workspace'))/'design'
from docs_dsl_contracts import authored
specs,catalog=authored(design)
ops={o['operationId']:o for o in json.loads((design/'platform/dsl/operation-manifest.json').read_text())['operations'] if o['module']=='docs'}
def expand(schema):
    if isinstance(schema,list):return [expand(v) for v in schema]
    if not isinstance(schema,dict):return schema
    if '$ref' in schema:return definition(schema['$ref'].split('/')[-1])
    return {k:expand(v) for k,v in schema.items() if k not in ['example','default'] and (k!='description' or isinstance(v,dict))}


def definition(n):
    return expand(specs[n])


def optional(value=None):
    return proc('default_value',[value,'missing'])


def command(op,nodes,**options):
    spec=catalog[op]
    asset=ops[op]
    leaf=Path(asset['targetAssetFile']).stem[len('docs_'):]
    reading=asset['target']['method']=='GET'
    request=expand(spec['request_schema'] or obj({}))
    fields=request['properties']
    required=request.setdefault('required',[])
    h={}
    params=dict(body=t('request.query' if reading else 'request.body'))
    schema=dict(body=request)
    for field in spec['parameters']:
        name=field['name']
        if field['in'] in ('path','query'):
            fields[name]=expand(field['schema'])
            if field.get('required'):
                required.append(name)
        elif name in ['Idempotency-Key','If-Match']:
            header='if_match' if name=='If-Match' else 'key'
            h[name]=schema[header]=dict(type='string',pattern='^"[1-9][0-9]{0,15}"$') if name=='If-Match' else key
            params[header]=t('request.header["'+name+'"]')
    result=definition(spec['response'])
    inputs=obj(dict(header=obj(h),query=request if reading else obj({}),body=obj({}) if reading else request))
    args=[dict(key=k,processors=['trim']) if k=='name' else
          dict(key=k,processors=[optional(50),as_number]) if k=='limit' else
          dict(key=k,processors=[as_number]) if reading and fields[k].get('type')=='integer' else
          k if k in required else dict(key=k) for k in fields]
    endpoint=dict(schemaVersion=2,module='docs',uuid=asset['reservedDslUuid'],alias=op,method=asset['target']['method'],
        inputSchema=inputs,resultSchema=result,request=dict(header=list(h),query=args if reading else [],body=[] if reading else args),
        blocks=graph([call('command',leaf,params)]),response=b('command.result'))
    fragment(leaf,obj(schema),result,nodes,transaction={**tx,'retries':3},**options)
    save(root/asset['targetAssetFile'],endpoint)
    contract(leaf+'.request',request)
    contract(leaf+'.response',result)


def compare_on(name,operator,value):
    return dict(group=False,fieldName=name,fieldValue=value,conditionType=operator)


def update(name,table,where,values,extra=None):
    return db(name,'update',table,'affected',fields=values,conditions=cond(where)+(extra or []),increments=dict(row_version='1'))


def listed(name,table,fields,where,limit=100,order='id',direction='ASC',extra=None):
    return db(name,'list',table,'datas',fields=fields.split(),conditions=cond(where)+(extra or []),
              orderBy=[dict(fieldName=order,direction=direction)],limit=limit)


def hashed(path='params'):
    return t(path,'canonical_json',proc('digest','hex'))


def claim(op):
    return call('receipt','request_begin',dict(operation=op,key=p('key'),request_hash=hashed()))


def finish(result):
    return call('finish','request_finish',dict(id=b('receipt.result.id'),request_hash=hashed(),result=result))


def access(rank=1):
    return [call('session','session'),call('access','access',dict(resource_id=public)),check('document',ac('resource.kind',cmp('document')),missing),
            check('authorized',ac('rank',cmp(rank,'ge')),deny)]


def queue_compact(name,window,offset):
    when=b('clock.data.at',proc('datetime_normalize',dict(floorSeconds=window,offsetSeconds=offset,precision='microsecond')))
    return call(name,'platformjobs__docs_compact_schedule',dict(payload=dict(resource_id=res('id'),event_id=uid,due_at=when)))


def record(action,kind,details):
    return [call('audit','audit__record_docs_file',dict(action=action,id=res('public_id'),changes=details)),
            call('event','record_subject_event',dict(resource_id=res('id'),type=kind,version=res('row_version',inc()),payload=details))]


def lookup_resource():
    return [read('resource','doc_resource','id public_id tenant_id row_version',dict(tenant_id=owner,id=res('id'),state='active',kind='document'),'update'),
            exists('resource'),check('version',b('resource.data.row_version',cmp(res('row_version'))),cas)]


def bump():
    return [update('bump','doc_resource',dict(tenant_id=owner,id=res('id'),row_version=res('row_version')),dict(updated_at=now)),one('bump')]


body=lambda k,*ops:p('body.'+k,*ops)
res=lambda k,*ops:p('resource.'+k,*ops)
ac=lambda k,*ops:b('access.result.'+k,*ops)
row=lambda k,*ops:b('row.data.'+k,*ops)
state=lambda k,*ops:b('candidate.result.'+k,*ops)
public=body('resource_id')
scope=dict(fragmentUuid='docs__files_owner_subject',params=dict(target_id=public))
owner=t('subject.tenantId')
pk=dict(tenant_id=owner,resource_id=res('id'))
fields='id public_id row_version epoch head_seq state_data state_vector render_json'
seq=dict(type='integer',minimum=0,maximum=9007199254740991)
string=dict(type='string')
i=t('iteration.item')
now=b('clock.data.at')
uid=b('uuid.value')
invalid='CONTENT_INVALID'
deny='FORBIDDEN'
epoch='EPOCH_MISMATCH'
sync_err='SYNC_REQUIRED'
prior=b('receipt.result.replayed')
content=definition('Content')
payload_digest=body('payload',proc('binary_codec',{'from':'base64','to':'bytes'}),proc('digest','hex'))
snap=lambda read:dict(epoch=read('epoch',as_number),head_seq=read('head_seq',as_number),
           document=read('render_json'),state_update=encoded(read('state_data')),state_vector=encoded(read('state_vector')))
fragment('content_difference',obj(dict(state_data=string,state_vector=string)),obj(dict(state_vector=string,state_update=string)),[],
         t('params','crdt_diff'),transaction=None)
snapshot_result=obj(dict(content=content,watermark=seq,reset_required=boolean))
difference=dict(**snap(row),state_update_override=None)
difference['state_update']=b('diff.result.state_update')
del difference['state_update_override']
fragment('content_snapshot',obj(dict(resource=any_object,body=any_object)),snapshot_result,[
    read('row','doc_content',fields,pk,'share'),exists('row'),
    read('policy','doc_policy','event_head',dict(tenant_id=owner)),exists('policy'),
    branch('known',body('epoch',optional(),'not_null'),'same',None),
    branch('same',row('epoch',as_number,cmp(body('epoch'))),'vector',None),
    branch('vector',body('state_vector',optional(),'not_null'),'diff',None),
    call('diff','content_difference',dict(state_data=encoded(row('state_data')),state_vector=body('state_vector')))
],responses={k:dict(content=difference if k=='diff' else snap(row),watermark=b('policy.data.event_head',as_number),
    reset_required=k=='same_no')for k in ['known_no','same_no','vector_no','diff']})
args=dict(resource=ac('resource'),body=p('body'))
read_current=call('read','content_snapshot',args,scope)
command('docContentGet',[*access(),read_current],response=b('read.result.content'))
command('docSync',[*access(),call('project','resource_projection',dict(access=b('access.result'))),read_current],
    response=dict(resource=b('project.result'),**{k:b('read.result.'+k)for k in ['content','watermark','reset_required']}))

fragment('content_merge',obj(dict(state_data=string,payload=string)),any_object,[],t('params','crdt_merge'),transaction={**tx,'mode':'savepoint'})
fragment('content_validate_binding',obj(dict(resource_id=ident,id=uuid)),saved,[
    read('binding','doc_file_binding','id usage',dict(tenant_id=owner,resource_id=p('resource_id'),public_id=p('id'),removed_at=None)),
    exists('binding',invalid),check('usable',b('binding.data.usage',cmp('attachment')),invalid)
],done)
fragment('content_check_anchor',obj(dict(thread=any_object,ids=dict(type='array'),at=string)),saved,[
    branch('keep',p('ids',proc('array_filter',dict(const=p('thread.block_id'))),'canonical_json',cmp('[]')),'orphan',None),
    update('orphan','doc_comment_thread',dict(tenant_id=owner,id=p('thread.id'),row_version=p('thread.row_version')),
           dict(anchor_state='orphaned',updated_at=p('at'))),one('orphan')
],done)
def materialized():
    return dict(state_data=binary(state('state_data')),state_vector=binary(state('state_vector')),
                **{k:state(k)for k in ['render_json','body_bytes','block_count']},updated_at=now)


new_seq=row('head_seq',inc())
change=dict(epoch=row('epoch',as_number),content_seq=row('head_seq',as_number,proc('integer_add',1)),
        update_id=body('update_id'),mention_ids=b('mentions.results',proc('array_filter',dict(required=['fresh'],properties=dict(fresh=dict(const=True)))),proc('array_map','/id')),action='content.updated')
ack=lambda seq,request:dict(update_id=body('update_id'),epoch=body('epoch'),seq=seq,persisted=True,request_id=request)
fragment('content_append',obj(dict(resource=any_object,body=any_object,prior=boolean)),definition('Ack'),[
    *lookup_resource(),read('row','doc_content',fields,pk,'update'),exists('row'),
    check('epoch',row('epoch',as_number,cmp(body('epoch'))),epoch),
    read('prior','doc_update','id public_id payload_hash seq',dict(**pk,epoch=row('epoch'),update_id=body('update_id'))),
    branch('replay',b('prior.data','not_null'),'hash','first'),
    check('first',p('prior',cmp(False)),sync_err,nextBlock='clock'),
    check('hash',b('prior.data.payload_hash',cmp(payload_digest)),conflict,nextBlock=None),
    clock(),call('candidate','content_merge',dict(state_data=encoded(row('state_data')),payload=body('payload')),
        nextBlock='mention_limit',errorNextBlock='invalid'),
    check('invalid',False,invalid),
    check('mention_limit',state('mention_ids.length',cmp(500,'le')),'CONTENT_TOO_LARGE'),
    loop('mentions',state('mention_ids'),'content_mention',dict(resource_id=res('id'),public_id=i),500,'links'),
    loop('links',state('binding_ids'),'content_validate_binding',dict(resource_id=res('id'),id=i),1000,'anchors'),
    listed('anchors','doc_comment_thread','id row_version block_id',dict(**pk,anchor_state='attached'),1000),
    check('bounded',b('anchors.datas.length',cmp(1000,'lt')),'CONTENT_TOO_LARGE'),
    loop('check_anchors',b('anchors.datas'),'content_check_anchor',dict(thread=i,ids=state('block_ids'),at=now),1000,'save'),
    update('save','doc_content',dict(**pk,row_version=row('row_version')),dict(**materialized(),head_seq=new_seq)),one('save'),
    random(),create('log','doc_update',dict(**pk,public_id=uid,epoch=row('epoch'),seq=new_seq,update_id=body('update_id'),
        actor_member_id=member,payload=binary(body('payload')),payload_hash=payload_digest)),
    *bump(),*record('docUpdateAppend','content',change),
    queue_compact('snapshot',300,300),queue_compact('sweep',86400,8*86400)
],responses=dict(hash=ack(b('prior.data.seq',as_number),b('prior.data.public_id')),
                 sweep=ack(change['content_seq'],uid)))
command('docUpdateAppend',[
    *access(2),claim('docUpdateAppend'),call('append','content_append',dict(**args,prior=prior),scope),
    branch('old',prior,None,'finish'),finish(dict(id=body('update_id'),seq=b('append.result.seq')))
],response=b('append.result'))


def dbfn(name,fn,fields,args,limit=1):
    return step(name,'callDbFunction',dict(datasource='Lark',functionName='feishu_admin.'+fn,
             fields=fields.split(),args=args,limit=limit,mode='read'),'data' if limit==1 else 'datas')


def position(op,filters):
    return call('position','resource_position',dict(scope=op,filters=filters,cursor=body('cursor',optional(''))))


def page(table,fields,where,order,extra=None,direction='ASC',relations=None):
    return dict(db('items','page',table,'datas',fields=fields.split(),conditions=cond(where)+(extra or []),
        page=1,pageSize=body('limit'),orderBy=[dict(fieldName=order,direction=direction)],
        **(dict(relations=relations) if relations else {})),outputs=['datas','hasNextPage'])


def actor():
    return [dbfn('actor','read_docs_content_actor','member_public_id',[p('resource_id'),p('item.actor_member_id')]),exists('actor')]


item=lambda k,*ops:p('item.'+k,*ops)
member_public=b('actor.data.member_public_id')
version_fields='id public_id epoch seq name created_at actor_member_id'
version_snapshot=version_fields+' render_json state_data'
visible_snapshot=dict(**pk,public_id=body('version_id'))
history_conditions=[compare_on('reason','NEQ','export')]
fragment('content_version_item',obj(dict(resource_id=ident,public_id=uuid,item=any_object)),definition('Version'),actor(),
    dict(resource_id=p('public_id'),id=item('public_id'),actor_id=member_public,name=item('name'),created_at=item('created_at'),
       epoch=item('epoch',as_number),seq=item('seq',as_number)))
fragment('content_update_item',obj(dict(resource_id=ident,public_id=uuid,item=any_object)),definition('Update'),[
    *actor(),read('update','doc_update','payload',dict(tenant_id=owner,resource_id=p('resource_id'),id=item('id'))),
    exists('update',sync_err)
],dict(actor_id=member_public,payload=encoded(b('update.data.payload')),epoch=item('epoch',as_number),seq=item('seq',as_number),update_id=item('update_id')))
position_args=dict(resource=any_object,body=any_object,start=any_object)
start=p('start.key',optional(body('after_seq')))
end=b('items.datas',proc('array_slice',[body('limit',proc('integer_add',-1)),1]))
fragment('content_page_end',obj(dict(rows=dict(type='array'),key=string)),any_object,[
    check('found',p('rows.length',cmp(1)),sync_err),
    branch('seq',p('key',cmp('seq')),None,None)
],responses=dict(seq_yes=dict(key=p('rows[0].seq',as_number)),seq_no=dict(key=p('rows[0].id'))),transaction=None)
for is_update in [True,False]:
    op='docUpdatesGet' if is_update else 'docVersionList'
    name='content_updates' if is_update else 'content_versions'
    filters=dict(resource_id=public,**(dict(epoch=body('epoch'),after_seq=body('after_seq'))if is_update else {}))
    listed_pk=dict(**pk,**(dict(epoch=row('epoch'))if is_update else {}))
    z='seq' if is_update else 'id'
    step_type='content_update_item' if is_update else 'content_version_item'
    generation=[read('row','doc_content','head_seq epoch',pk,'share'),exists('row'),check('epoch',row('epoch',as_number,cmp(body('epoch'))),epoch),
       check('head',row('head_seq',as_number,cmp(start,'ge')),sync_err)]if is_update else []
    select=[page('doc_update','id epoch seq actor_member_id update_id',listed_pk,'seq',[compare_on('seq','GT',start)]),
       branch('more',row('head_seq',as_number,cmp(start,'gt')),'found','project'),
       check('found',b('items.datas.length',cmp(0,'gt')),sync_err),
       check('next',b('items.datas[0].seq',as_number,proc('integer_add',-1),cmp(start)),sync_err),
       check('retained',b('items.datas[0].seq',as_number,cmp(body('after_seq'),'gt')),sync_err)
       ]if is_update else [page('doc_version',version_fields,pk,'id',
         [*history_conditions,compare_on('id','LT',p('start.key',optional('9223372036854775807')))],'DESC')]
    if is_update:
        select[0]['inputs']['fields'].append('created_at')
        select.insert(0,clock())
        select[-1]=check('retained',b('items.datas[0].created_at',cmp(b('clock.data.at',proc('datetime_normalize',dict(subtractDays=7))),'ge','datetime')),sync_err)
    projected=b('project.results')
    fragment(name,obj(position_args),obj(dict(items=dict(type='array'),next=any_object,more=boolean)),[
        *generation,*select,
        loop('project',b('items.datas'),step_type,dict(resource_id=res('id'),public_id=res('public_id'),item=i),100,'overflow'),
        branch('overflow',b('items.hasNextPage'),'end',None),
        call('end','content_page_end',dict(rows=end,key=z))
    ],responses=dict(end=dict(items=projected,next=b('end.result'),more=True),
       overflow_no=dict(items=projected,next={},more=False)))
    command(op,[*access(1 if is_update else 2),position(op,filters),
       call('page',name,dict(**args,start=b('position.result.position')),scope),
       branch('more',b('page.result.more'),'seal',None),
       call('seal','cursor_seal',dict(scope=op,filter_hash=b('position.result.hash'),position=b('page.result.next')))
    ],responses=dict(more_no=dict(items=b('page.result.items'),has_more=False,next_cursor=None),
          seal=dict(items=b('page.result.items'),has_more=True,next_cursor=b('seal.result.cursor'))))

def freeze(name,reason,title):
    return [random(name+'_id'),create(name,'doc_version',dict(**pk,public_id=b(name+'_id.value'),
        state_data=row('state_data'),render_json=row('render_json'),epoch=row('epoch'),seq=row('head_seq'),
        actor_member_id=member,name=title,reason=reason)),
        call(name+'_pin','version_pin',dict(resource_id=res('id'),public_id=res('public_id'),version=b(name+'_id.value')))]


def version_info(name,where):
    return [read(name,'doc_version',version_fields,where),exists(name),
        call(name+'_item','content_version_item',dict(resource_id=res('id'),public_id=res('public_id'),item=b(name+'.data')))]


def version_lookup():
    return [db('history','read','doc_version','data',fields=version_snapshot.split(),conditions=cond(visible_snapshot)+history_conditions),exists('history')]


version_change=dict(epoch=row('epoch',as_number),content_seq=row('head_seq',as_number),version_id=b('save_id.value'),action='version.created')
fragment('content_named',obj(dict(resource=any_object,body=any_object)),definition('Version'),[
    *lookup_resource(),read('row','doc_content',fields,pk,'update'),exists('row'),clock(),
    *freeze('save','manual',body('name')),*version_info('saved',dict(**pk,public_id=b('save_id.value'))),
    *bump(),*record('docVersionCreate','metadata',version_change)
],b('saved_item.result'))
fragment('content_known_version',obj(dict(resource=any_object,id=uuid)),definition('Version'),
    version_info('saved',dict(**pk,public_id=p('id'))),b('saved_item.result'))
fragment('content_version',obj(dict(resource=any_object,body=any_object)),content,[
    *version_lookup(),
    call('diff','content_difference',dict(state_data=encoded(b('history.data.state_data')),state_vector='AA=='))
],dict(epoch=b('history.data.epoch',as_number),head_seq=b('history.data.seq',as_number),
        document=b('history.data.render_json'),state_vector=b('diff.result.state_vector'),state_update=encoded(b('history.data.state_data'))))
command('docVersionCreate',[*access(2),claim('docVersionCreate'),
    branch('prior',prior,'again','create'),
    call('again','content_known_version',dict(resource=ac('resource'),id=b('receipt.result.result.id')),scope,nextBlock=None),
    call('create','content_named',args,scope),finish(dict(id=b('create.result.id')))
],responses=dict(again=b('again.result'),finish=b('create.result')))
command('docVersionGet',[*access(2),call('history','content_version',args,scope)],response=b('history.result'))
fragment('content_reset',obj(dict(document=any_object)),any_object,[],p('document','crdt_reset'),transaction=None)
reset_change=dict(epoch=row('epoch',as_number,proc('integer_add',1)),content_seq=0,version_id=body('version_id'),action='epoch_changed')
fragment('content_restore',obj(dict(resource=any_object,body=any_object)),content,[
    *lookup_resource(),read('row','doc_content',fields,pk,'update'),exists('row'),
    *version_lookup(),clock(),*freeze('backup','pre_restore',''),
    call('candidate','content_reset',dict(document=b('history.data.render_json'))),
    loop('links',state('binding_ids'),'content_validate_binding',dict(resource_id=res('id'),id=i),1000,'save'),
    update('save','doc_content',dict(**pk,row_version=row('row_version')),dict(**materialized(),epoch=row('epoch',inc()),head_seq='0')),one('save'),
    update('orphan','doc_comment_thread',dict(**pk,anchor_state='attached'),dict(anchor_state='orphaned',updated_at=now)),
    *bump(),*record('docVersionRestore','restore',reset_change)
],dict(epoch=reset_change['epoch'],head_seq=0,document=state('render_json'),state_vector=state('state_vector'),state_update=state('state_data')))
command('docVersionRestore',[
    *access(3),claim('docVersionRestore'),
    branch('prior',prior,'again','match'),
    dict(read_current,uuid='again',nextBlock='stored'),
    check('stored',b('again.result.content.epoch',cmp(b('receipt.result.result.epoch'))),epoch,nextBlock='same'),
    check('same',b('again.result.content.head_seq',cmp(0)),cas,nextBlock=None),
    check('match',p('if_match',cmp(dict(template='"{{blocks.access.outputs.result.resource.row_version}}"'))),cas),
    call('restore','content_restore',args,scope),finish(dict(id=body('version_id'),epoch=b('restore.result.epoch')))
],responses=dict(same=b('again.result.content'),finish=b('restore.result')))


# Tenant event feed scans by committed seq, never by count of authorized results.
event_schema=definition('Event')
known_types=event_schema['properties']['type']['enum']
def expose_event(kind):
    return dict(include=True,value=dict(id=item('public_id'),seq=item('seq',as_number),
      resource_id=item('resource_uuid',optional()),type=kind,version=item('resource_version',as_number)))


fragment('content_event_projection',obj(dict(item=any_object)),obj(dict(include=boolean,value=any_object)),[
    branch('typed',item('resource_id','not_null'),'resource','policy'),
    branch('policy',item('event_type',cmp('policy')),None,None),
    branch('resource',item('resource_uuid','not_null'),'visibility','deny'),
    call('visibility','visibility',dict(resource_id=item('resource_uuid'))),
    branch('granted',b('visibility.result.can_read'),'content','deny'),
    branch('content',item('payload.epoch',optional(),'not_null'),'state','types'),
    branch('state',item('payload.content_seq',optional(),'not_null'),'change','types'),
    branch('change',item('event_type',cmp('content')),None,'types'),
    *[branch('types' if n==0 else 'kind_'+kind,item('event_type',cmp(kind)),None,
        'kind_'+known_types[n+1] if n+1<len(known_types) else None) for n,kind in enumerate(known_types)],
    check('deny',True,missing)
],responses=dict(**{('types' if n==0 else 'kind_'+kind)+'_yes':expose_event(kind) for n,kind in enumerate(known_types)},
    **{'kind_'+known_types[-1]+'_no':expose_event('metadata')},policy_yes=expose_event('policy'),
    change_yes=dict(include=True,value=dict(**expose_event('content')['value'],epoch=item('payload.epoch'),content_seq=item('payload.content_seq'))),
    deny=dict(include=False,value={}),policy_no=dict(include=False,value={})))
events_after=b('position.result.position.key',optional(body('after_seq')))
visible_events=b('project.results',proc('array_filter',dict(properties=dict(include=dict(const=True)),required=['include'])),proc('array_map','/value'))
command('docEventsGet',[
    call('session','session'),position('docEventsGet',dict(after_seq=body('after_seq'))),
    read('policy','doc_policy','event_head',dict(tenant_id=tenant)),exists('policy'),
    check('head',b('policy.data.event_head',as_number,cmp(events_after,'ge')),sync_err),
    clock(),page('doc_event','created_at public_id seq resource_id event_type resource_version payload',dict(tenant_id=tenant),'seq',[
           compare_on('seq','GT',events_after),compare_on('seq','LE',b('policy.data.event_head'))],
        relations=[dict(type='left',alias='resource',localField='resource_id',foreignField='id',
             table='feishu_admin.doc_resource',fields=[dict(field='public_id',**{'as':'resource_uuid'})])]),
    branch('rows',b('items.datas.length',cmp(0,'gt')),'next','empty'),
    check('empty',b('policy.data.event_head',as_number,cmp(events_after)),sync_err,nextBlock=None),
    check('next',b('items.datas[0].seq',as_number,proc('integer_add',-1),cmp(events_after)),sync_err),
    check('retained',b('items.datas[0].created_at',cmp(b('clock.data.at',proc('datetime_normalize',dict(subtractDays=7))),'ge','datetime')),sync_err),
    loop('project',b('items.datas'),'content_event_projection',dict(item=i),100,'anchor'),
    call('anchor','content_page_end',dict(rows=b('items.datas',proc('array_slice',[b('items.datas.length',proc('integer_add',-1)),1])),key='seq')),
    call('seal','cursor_seal',dict(scope='docEventsGet',filter_hash=b('position.result.hash'),position=b('anchor.result')))
],responses=dict(empty=dict(items=[],has_more=False,next_cursor=None),seal=dict(items=visible_events,has_more=b('items.hasNextPage'),next_cursor=b('seal.result.cursor'))))

ticket_error='TICKET_INVALID'
ticket_url=t('now',proc('env_value','larkDocsSocketUrl'))
ticket_result=definition('Ticket')
ticket_key='lark.docs.ticket'
ticket_aad='docs.wss.session.v1'
sealed_aad=dict(template='docs.wss.receipt.v1:{{identity.sessionPublicId}}:{{params.body.resource_id}}:{{params.key}}')
def crypt(name,operation,data,aad):
    return dict(step(name,'secretCrypto',dict(operation=operation,credentialRef=ticket_key,data=data,aad=aad)),outputs=['value','valid'])


def session_claims():
    return dict(template='["{{identity.sessionId}}","{{identity.sessionGeneration}}","{{identity.authVersion}}","{{browser.id}}","{{browser.publicId}}"]')


def receipt_ticket(key):
    return dict(ticket=b(key+'.value'),websocket_url=ticket_url,expires_at=b('store.result.expires_at'),epoch=b('store.result.epoch'))


ticket_scope=dict(**pk,member_id=member,ticket_hash=p('hash'))
ticket_args=dict(resource=any_object,hash=digest)
fragment('content_ticket',obj(dict(**ticket_args,again=boolean)),obj(dict(epoch=version,expires_at=string)),[
    read('row','doc_content','epoch',pk,'share'),exists('row'),
    clock(),branch('prior',p('again'),'ticket','uuid'),
    random(),create('issue','doc_ticket',dict(**ticket_scope,public_id=uid,epoch=row('epoch'),created_at=now,
        expires_at=b('clock.data.at',proc('datetime_normalize',dict(offsetSeconds=60,precision='microsecond'))))),
    read('ticket','doc_ticket','expires_at epoch',dict(**ticket_scope,used_at=None,epoch=row('epoch'))),
    exists('ticket',ticket_error),check('unexpired',b('ticket.data.expires_at',cmp(now,'gt','datetime')),ticket_error)
],dict(epoch=row('epoch',as_number),expires_at=b('ticket.data.expires_at')))
command('docTicketCreate',[
    *access(),claim('docTicketCreate'),branch('replay',prior,'unseal','ticket'),
    crypt('unseal','decrypt',b('receipt.result.result.receipt'),sealed_aad),
    check('valid',b('unseal.valid'),ticket_error),
    call('again','content_ticket',dict(resource=ac('resource'),again=True,hash=b('unseal.value',proc('digest','hex'))),scope,nextBlock=None),
    crypt('ticket','encrypt',session_claims(),ticket_aad),
    call('store','content_ticket',dict(resource=ac('resource'),again=False,hash=b('ticket.value',proc('digest','hex'))),scope),
    crypt('wrap','encrypt',b('ticket.value'),sealed_aad),finish(dict(receipt=b('wrap.value')))
],responses=dict(again=dict(ticket=b('unseal.value'),websocket_url=ticket_url,expires_at=b('again.result.expires_at'),epoch=b('again.result.epoch')),
    finish=receipt_ticket('ticket')))


# The opaque ticket carries an authenticated, encrypted binding to the original
# browser session. The database stores only its digest, epoch and member FK.
packet=dict(type='string',minLength=32,maxLength=256)
fragment('socket_route',obj(dict(ticket=packet)),obj(dict(resource_id=uuid,memberId=ident,tenantId=ident,
        hash=digest,claims=dict(type='array',minItems=5,maxItems=5,items=string))),[
    crypt('open','decrypt',p('ticket'),ticket_aad),check('authentic',b('open.valid'),ticket_error),
    dbfn('route','read_docs_ticket_target','tenant_id resource_public_id member_id member_tenant_id epoch ticket_public_id',[p('ticket',proc('digest','hex'))]),
    exists('route',ticket_error)
],dict(resource_id=b('route.data.resource_public_id'),memberId=b('route.data.member_id'),tenantId=b('route.data.member_tenant_id'),
    hash=p('ticket',proc('digest','hex')),claims=b('open.value','json_parse')))
watermark=obj(dict(epoch=version,head_seq=seq))
identifiers=dict(epoch=row('epoch',as_number),head_seq=row('head_seq',as_number))
fragment('content_consume',obj(ticket_args),watermark,[
    read('row','doc_content','epoch head_seq',pk,'share'),exists('row'),
    read('ticket','doc_ticket','id epoch expires_at',dict(**ticket_scope,used_at=None),'update'),exists('ticket',ticket_error),
    clock(),check('unexpired',b('ticket.data.expires_at',cmp(now,'gt','datetime')),ticket_error),
    check('epoch',row('epoch',cmp(b('ticket.data.epoch'))),epoch),
    update('consume','doc_ticket',dict(tenant_id=owner,id=b('ticket.data.id'),used_at=None),dict(used_at=now)),one('consume',ticket_error)
],identifiers)
fragment('content_watermark',obj(dict(resource=any_object)),watermark,[
    read('row','doc_content','epoch head_seq',pk,'share'),exists('row')
],identifiers)
doc_rid=p('resource_id')
direct_scope=dict(fragmentUuid='docs__files_owner_subject',params=dict(target_id=doc_rid))
fragment('socket_authenticate',obj(dict(resource_id=uuid,hash=digest)),obj(dict(principal=any_object,watermark=watermark)),[
    call('session','auth__require_cookie_session'),
    check('member',b('session.result.memberId',cmp(member)),ticket_error),
    call('access','access',dict(resource_id=doc_rid)),
    call('consume','content_consume',dict(resource=ac('resource'),hash=p('hash')),direct_scope)
],dict(principal=b('session.result'),watermark=b('consume.result')))
fragment('socket_guard',obj(dict(resource_id=uuid)),watermark,[
    call('session','session'),call('access','resolve_access',dict(target_id=doc_rid)),check('visible',ac('rank',cmp(1,'ge')),deny),
    call('read','content_watermark',dict(resource=ac('resource')),direct_scope)
],b('read.result'),transaction={**tx,'retries':3})

wire=json.loads((design/'docs/tech-doc/api/realtime.json').read_text())
frame_bindings=dict(hello='socket_authenticate',update='doc_update_append',sync='doc_updates_get',
    ping='socket_guard',pong='socket_guard',presence='socket_guard')
frames=[]
(schemas/'realtime').mkdir(parents=True,exist_ok=True)
for k,item_schema in wire['frames'].items():
    path='realtime/'+k
    contract(path,expand(item_schema['schema']))
    direction={'both':'both','client→server':'in','server→client':'out'}[item_schema['direction']]
    frames.append(dict(type=k,direction=direction,contract='contracts/docs/'+path+'.json',persistent=k in ['update','ack','content'],
        **(dict(fragmentUuid='docs__'+frame_bindings[k]) if k in frame_bindings else {})))
save(assets/'ws/docs.json',dict(schemaVersion=1,module='docs',path='/api/docs/v1/realtime',protocol='docs.realtime.v1',
    authenticateFragment='docs__socket_authenticate',frames=frames,
    limits=dict(maxFrameBytes=352256,maxBufferedBytes=1048576,authenticationTimeoutMs=5000)))


# Enqueue one coalesced snapshot per document and five-minute UTC bucket.
# A separate daily wake guarantees eventual retention GC after edits stop.
due=lambda seconds,delay: b('clock.data.at',proc('datetime_normalize',dict(floorSeconds=seconds,offsetSeconds=delay,precision='microsecond')))
compact_payload=obj(dict(resource_id=ident,event_id=uuid,due_at=dict(type='string',format='date-time')))
contract('compact.job',compact_payload)
compact_key=dict(template='docs.compact:{{params.payload.resource_id}}:{{params.payload.due_at}}')
job_kind='docs.compact'
job_input=obj(dict(payload=compact_payload))
job_rid=p('payload.resource_id')
job_scope=dict(tenant_id=tenant,resource_id=job_rid)
job_now=b('clock.data.at')
job_event=p('payload.event_id')
job_key=dict(kind=job_kind,dedupe_key=compact_key,source_event_id=job_event)
job_failed='DOC_JOB_INVALID'
for name,scope_tenant in [('docs_compact_schedule',owner),('docs_compact_defer',tenant)]:
    fragment(name,job_input,saved,[
        random(),db('queue','upsert','platform_job',None,fields=dict(**job_key,public_id=uid,
           tenant_id=scope_tenant,payload=p('payload'),available_at=p('payload.due_at'),max_attempts=5),
           conflictFields=['kind','dedupe_key'],conflictAction='doNothing',idField='public_id')
    ],done,module='platformjobs')
fragment('docs_compact_claim',job_input,saved,[
    check('kind',t('job.kind',cmp(job_kind)),job_failed),
    check('commit',t('job.phase',cmp('commit')),job_failed),
    check('role',t('job.workerRole',cmp('default')),job_failed),
    read('current','platform_job','payload lease_until available_at',dict(**job_key,public_id=t('job.publicId'),
        tenant_id=tenant,lease_owner=t('job.owner'),lease_token=t('job.token'),state='running')),exists('current',job_failed),
    clock(),check('live',b('current.data.lease_until',cmp(now,'gt','datetime')),job_failed),
    check('due',b('current.data.available_at',cmp(now,'le','datetime')),job_failed),
    check('same',p('payload','canonical_json',cmp(b('current.data.payload','canonical_json'))),job_failed)
],done,module='platformjobs')


def later(name,when):
    return call(name,'platformjobs__docs_compact_defer',dict(payload=dict(resource_id=job_rid,event_id=job_event,due_at=when)),nextBlock=None)


cut=b('clock.data.at',proc('datetime_normalize',dict(subtractDays=7,precision='microsecond')))
job_finish=obj(dict(job=obj(dict(state=dict(const='success')))))
fragment('compact',job_input,job_finish,[
    call('claim','platformjobs__docs_compact_claim',dict(payload=p('payload'))),
    read('resource','doc_resource','id public_id state',dict(tenant_id=tenant,id=job_rid,kind='document'),'update'),
    branch('exists',b('resource.data','not_null'),'content',None),
    read('content','doc_content',fields,job_scope,'update'),
    branch('current',b('content.data','not_null'),'clock',None),
    clock(),listed('old','doc_update','id',job_scope,500,'id','ASC',[compare_on('created_at','LT',cut)]),
    branch('prune',b('old.datas.length',cmp(0,'gt')),'delete','active'),
    db('delete','delete','doc_update','affected',conditions=cond(job_scope)+[compare_on('id','IN',b('old.datas',proc('array_map','/id'))),
          compare_on('created_at','LT',cut)]),
    branch('overflow',b('old.datas.length',cmp(500)),'batch','active'),
    later('batch',b('clock.data.at',proc('datetime_normalize',dict(offsetSeconds=1,precision='microsecond')))),
    branch('active',b('resource.data.state',cmp('active')),'changed',None),
    branch('changed',b('content.data.head_seq',cmp('0','ne')),'recent',None),
    listed('recent','doc_version','id epoch seq created_at',job_scope,1,'id','DESC',[compare_on('reason','NEQ','export')]),
    branch('history',b('recent.datas.length',cmp(0,'gt')),'epoch','author'),
    branch('epoch',b('recent.datas[0].epoch',cmp(b('content.data.epoch'))),'ahead','elapsed'),
    branch('ahead',b('recent.datas[0].seq',cmp(b('content.data.head_seq'))),None,'elapsed'),
    branch('elapsed',b('recent.datas[0].created_at',cmp(b('clock.data.at',proc('datetime_normalize',dict(subtractMinutes=5))),'le','datetime')),'author','defer'),
    later('defer',b('recent.datas[0].created_at',proc('datetime_normalize',dict(offsetSeconds=301,precision='microsecond')))),
    read('author','doc_update','actor_member_id',dict(**job_scope,epoch=b('content.data.epoch'),seq=b('content.data.head_seq'))),
    branch('present',b('author.data','not_null'),'uuid',None),
    random(),create('version','doc_version',dict(**job_scope,public_id=uid,name='',reason='auto',
       actor_member_id=b('author.data.actor_member_id'),epoch=b('content.data.epoch'),seq=b('content.data.head_seq'),
       state_data=b('content.data.state_data'),render_json=b('content.data.render_json'))),
    call('pin','auto_version_pin',dict(resource_id=job_rid,public_id=b('resource.data.public_id'),version=uid))
],dict(job=dict(state='success')))
save(assets/'jobs/docs.compact.json',dict(schemaVersion=1,module='docs',kind=job_kind,trigger='event',
    inputContract='contracts/docs/compact.job.json',fragmentUuid='docs__compact',workerRole='default',outcomeField='job',
    retry=dict(maxAttempts=5),lease=dict(seconds=60,renewSeconds=20),budget=dict(timeoutMs=30000,maxSteps=50000,maxItems=1000)))


# A frozen version owns independent Files references. The source attachment
# remains linked while either the current document or an older version uses it.
for autonomous in [False,True]:
    route_tenant=tenant if autonomous else owner
    prefix='auto_version' if autonomous else 'version'
    pin_scope=dict(tenant_id=route_tenant,resource_id=p('resource_id'))
    pin_input=dict(resource_id=ident,public_id=uuid,version_id=ident)
    fragment('docs_'+prefix+'_reference',obj(dict(public_id=uuid,object_id=ident,source=uuid,target=uuid)),saved,[
        read('active','stored_object','id',dict(tenant_id=route_tenant,id=p('object_id'),object_state='ready',scan_state='clean'),'update'),
        exists('active',invalid),
        read('source','file_reference','id',dict(tenant_id=route_tenant,stored_object_id=p('object_id'),resource_kind='doc',
             resource_public_id=p('public_id'),binding_public_id=p('source'),removed_at=None)),exists('source',invalid),
        random(),create('reference','file_reference',dict(public_id=uid,tenant_id=route_tenant,stored_object_id=p('object_id'),
             resource_kind='doc',resource_public_id=p('public_id'),binding_public_id=p('target')))
    ],done,module='files')
    fragment(prefix+'_pin_one',obj(dict(**pin_input,binding=any_object)),saved,[
        db('attached','read','doc_version','data',fields=['id'],conditions=cond(dict(**pin_scope,id=p('version_id')))+[
            compare_on('render_json','LIKE',p('binding.public_id'))]),
        branch('required',b('attached.data','not_null'),'uuid',None),
        random(),call('link','files__docs_'+prefix+'_reference',dict(public_id=p('public_id'),object_id=p('binding.stored_object_id'),
           source=p('binding.public_id'),target=uid)),
        create('historical','doc_file_binding',dict(**pin_scope,public_id=uid,usage='version',version_id=p('version_id'),
            file_version=0,stored_object_id=p('binding.stored_object_id')))
    ],done)
    fragment(prefix+'_pin',obj(dict(resource_id=ident,public_id=uuid,version=uuid)),saved,[
        read('version','doc_version','id',dict(**pin_scope,public_id=p('version'))),exists('version',invalid),
        listed('bindings','doc_file_binding','public_id stored_object_id',dict(**pin_scope,removed_at=None,usage='attachment'),1001,'stored_object_id'),
        check('bounded',b('bindings.datas.length',cmp(1000,'le')),'CONTENT_TOO_LARGE'),
        loop('pin',b('bindings.datas'),prefix+'_pin_one',dict(resource_id=p('resource_id'),public_id=p('public_id'),
           version_id=b('version.data.id'),binding=i),1000,None)
    ],done)


# The selected tenant is the verified resource owner. A mention must target a
# live member who will still pass the delivery worker's independent ACL check.
recipient_id=dict(type='string',minLength=1,maxLength=100)
fragment('docs_subject_recipient',obj(dict(public_id=recipient_id)),obj(dict(id=ident)),[
    read('candidate','member','id public_id',dict(tenant_id=owner,public_id=p('public_id'),
       account_status='active',employment_status='active',deleted_at=None)),exists('candidate',deny)
],dict(id=b('candidate.data.id')),module='organization')
source=json.loads((frags/'docs__notify_role.json').read_text().replace('identity.tenantId','subject.tenantId'))
source['uuid']='docs__mention_subject_role'
save(frags/'docs__mention_subject_role.json',source)
mention_input=obj(dict(resource_id=ident,public_id=recipient_id))
fragment('mention_subject_target',mention_input,obj(dict(id=ident)),[
    read('resource','doc_resource','id owner_member_id break_inheritance space_id',
         dict(tenant_id=owner,id=p('resource_id'),state='active')),exists('resource',deny),
    call('candidate','organization__docs_subject_recipient',dict(public_id=p('public_id'))),
    clock(),call('role','mention_subject_role',dict(resource=b('resource.data'),member_id=b('candidate.result.id'),
        member_public_id=p('public_id'),at=now)),
    check('granted',b('role.result.allowed'),deny)
],dict(id=b('candidate.result.id')))
fragment('content_mention',mention_input,obj(dict(fresh=boolean,id=recipient_id)),[
    db('previous','read','doc_content','data',fields=['id'],conditions=cond(dict(tenant_id=owner,resource_id=p('resource_id')))+[
        compare_on('render_json','LIKE',p('public_id'))]),
    branch('known',b('previous.data','not_null'),None,'validate'),
    call('validate','mention_subject_target',dict(resource_id=p('resource_id'),public_id=p('public_id')))
],responses=dict(known_yes=dict(fresh=False,id=p('public_id')),validate=dict(fresh=True,id=p('public_id'))))

