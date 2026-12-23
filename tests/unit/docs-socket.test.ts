import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import type {Hooks,Peer} from 'crossws'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {moduleError} from 'mokelay-server-core/utils/mokelay-error'
import {createDocsRealtimeHooks,docsPath,docsProtocol} from '../../server/utils/lark/docs-socket'
import type {MessengerHost} from '../../server/utils/lark/messenger-ws-commands'

const execute=vi.hoisted(()=>vi.fn())
vi.mock('mokelay-server-core/utils/orchestration',()=>({executeFragmentCommand:execute}))
vi.mock('../../server/utils/lark/application',()=>({larkPublicOrigins:()=>['https://test.local']}))

const asset=(path:string)=>JSON.parse(readFileSync('server/assets/lark/'+path,'utf8'))
const release={releaseId:'docs-wake-test',digest:'test',
  manifest:{internal:[{name:'docs.realtime.route',module:'docs',fragmentUuid:'docs__socket_route'}]},
  websocketDefinitions:()=>[asset('ws/docs.json')],readContract:asset}
const flush=()=>vi.advanceTimersByTimeAsync(0)
function gate(){
  let release!:()=>void
  const wait=new Promise<void>(resolve=>{release=resolve})
  return {wait,release}
}
let stop:()=>void
beforeEach(()=>{vi.useFakeTimers()})
afterEach(()=>{stop?.();execute.mockReset();vi.clearAllTimers();vi.useRealTimers()})

// Simulate interleaving transactions at the Fragment boundary. Real MySQL
// permission, content and revocation checks are in docs-collaboration.test.ts.
async function fixture(){
  const resource=randomUUID(),writerId=randomUUID()
  const state={epoch:1,commit:Promise.resolve(),read:Promise.resolve(),failure:''}
  const rows:Array<{epoch:number;seq:number;update_id:string;actor_id:string;payload:string}>=[]
  const readerCalls:string[]=[]
  execute.mockImplementation(async({fragmentUuid,params},{context})=>{
    const actor=context.principal
    const reader=actor?.memberId==='2'
    const mark=()=>({head_seq:rows.length,epoch:state.epoch})
    switch(fragmentUuid){
      case 'docs__socket_route':
        return {data:{claims:[params.ticket,'1','1',params.ticket,randomUUID()],
          tenantId:'1',memberId:params.ticket,resource_id:resource,hash:'hash'}}
      case 'auth__require_cookie_session':
        return {data:{...actor,memberPublicId:reader?randomUUID():writerId}}
      case 'docs__socket_authenticate':
        return {data:{principal:actor,watermark:mark()}}
      case 'docs__socket_guard':
        if(reader)readerCalls.push('guard')
        return {data:mark()}
      case 'docs__doc_update_append':{
        await state.commit
        const seq=rows.length+1,update_id=params.body.update_id
        // Deliberately differs from the incoming frame. Only the recipient's
        // own authorized page may supply content.
        rows.push({seq,epoch:1,actor_id:writerId,update_id,payload:'AQ=='})
        return {data:{update_id,seq,epoch:1,persisted:true,request_id:randomUUID()}}
      }
      case 'docs__doc_updates_get':{
        const {after_seq,epoch,limit}=params.body
        const items=rows.slice(after_seq,after_seq+limit),has_more=after_seq+items.length<rows.length
        if(reader){
          readerCalls.push('page:'+after_seq)
          await state.read
          if(state.failure)throw moduleError(state.failure,{message:'refused',statusCode:403})
        }
        if(epoch!==state.epoch)throw moduleError('EPOCH_MISMATCH',{message:'restored',statusCode:409})
        return {data:{items,has_more}}
      }
      default:throw new Error('Unexpected Fragment '+fragmentUuid)
    }
  })
  const adapter=createDocsRealtimeHooks({snapshot:async()=>release,runtime:{}} as unknown as MessengerHost,()=>true)
  stop=adapter.stop
  async function connect(ticket:string){
    const context={},closed=vi.fn(),frames:Array<Record<string,unknown>>=[]
    const headers=new Headers({origin:'https://test.local','sec-websocket-protocol':docsProtocol})
    const request={headers,context,url:'https://test.local'+docsPath} as unknown as Parameters<Hooks['upgrade']>[0]
    expect(await adapter.hooks.upgrade!(request)).toBeUndefined()
    let message!:(data:Buffer,binary:boolean)=>void
    await adapter.hooks.open!({context,websocket:{bufferedAmount:0,on:(_:string,fn:typeof message)=>{message=fn}},
      send:(data:string)=>frames.push(JSON.parse(data)),close:closed,terminate:vi.fn()} as unknown as Peer)
    const send=async(frame:object)=>{message(Buffer.from(JSON.stringify(frame)),false);await flush()}
    await send({type:'hello',ticket})
    expect(frames.shift()).toMatchObject({type:'sync',after_seq:0,epoch:1})
    return {frames,send,closed}
  }
  const writer=await connect('1'),reader=await connect('2')
  const append=()=>writer.send({type:'update',epoch:1,update_id:randomUUID(),payload:'AA=='})
  return {state,append,writer,reader,readerCalls}
}

it('uses committed sequence hints only, coalesces in-flight updates and restores the idle poll',async()=>{
  const {state,append,writer,reader,readerCalls}=await fixture()
  const commit=gate(),read=gate()
  state.commit=commit.wait
  state.read=read.wait
  await append()
  expect(writer.frames).toEqual([])
  expect(readerCalls).toEqual([])
  await vi.advanceTimersByTimeAsync(700)
  commit.release()
  await flush()
  expect(writer.frames[0]).toMatchObject({type:'ack',seq:1,persisted:true})
  await append()
  await append()
  expect(readerCalls).toEqual(['page:0'])
  expect(reader.frames).toEqual([])
  read.release()
  await flush()
  expect(readerCalls).toEqual(['page:0','page:1'])
  expect(reader.frames.map(({type,seq,payload})=>[type,seq,payload])).toEqual(
    [1,2,3].map(seq=>['content',seq,'AQ==']))
  await vi.advanceTimersByTimeAsync(799)
  expect(readerCalls).toEqual(['page:0','page:1'])
  await vi.advanceTimersByTimeAsync(1)
  expect(readerCalls).toEqual(['page:0','page:1','guard'])
})

it('combines overdue timers with a fresh presence check after a slow page',async()=>{
  const {state,append,writer,reader,readerCalls}=await fixture()
  const read=gate()
  state.read=read.wait
  await append()
  await writer.send({type:'presence',cursor:'new cursor',epoch:1})
  await vi.advanceTimersByTimeAsync(2400)
  expect(readerCalls).toEqual(['page:0'])
  expect(reader.frames).toEqual([])
  read.release()
  await flush()
  expect(readerCalls).toEqual(['page:0','guard'])
  expect(reader.frames.map(frame=>frame.type)).toEqual(['content','presence'])
})

it('does not send content when the recipient loses access after the writer committed',async()=>{
  const {state,append,reader,readerCalls}=await fixture()
  state.failure='RESOURCE_UNAVAILABLE'
  await append()
  expect(readerCalls).toEqual(['page:0'])
  expect(reader.frames).toEqual([{type:'revoked',code:'FORBIDDEN'}])
  expect(reader.closed).toHaveBeenCalledWith(4403)
})

it('reads the authoritative reset epoch on a restore racing a hinted page',async()=>{
  const {state,append,reader,readerCalls}=await fixture()
  const read=gate()
  state.read=read.wait
  await append()
  state.epoch=2
  read.release()
  await flush()
  expect(readerCalls).toEqual(['page:0','guard'])
  expect(reader.frames).toEqual([{type:'reset',epoch:2,reason:'restore'}])
  expect(reader.closed).toHaveBeenCalledWith(4409)
})
