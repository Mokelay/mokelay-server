import { lookup as lookupDns } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'

const blocked = new BlockList()
for (const [ip, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]] as const) blocked.addSubnet(ip,prefix,'ipv4')
for (const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3ffe::',16]] as const) blocked.addSubnet(ip,prefix,'ipv6')
const globalV6 = new BlockList(); globalV6.addSubnet('2000::',3,'ipv6')
export function isPublicFederationAddress(address:string) {
  const family=isIP(address)
  return family===4 ? !blocked.check(address,'ipv4') : family===6 && globalV6.check(address,'ipv6') && !blocked.check(address,'ipv6')
}
export type FederationTransportOptions = {
  deadline: number
  signal?: AbortSignal
  allowLoopbackTest?: boolean
  lookup?: typeof lookupDns
}
/** Resolve every approved endpoint, reject mixed public/private answers, and pin
 * the selected address on the real connection while retaining the TLS hostname.
 * No caller-controlled redirects, proxy settings, DNS re-resolution or headers. */
export async function createFederationTransport(endpoints: readonly string[], options: FederationTransportOptions) {
  const approved=new Map<string,{url:URL,address:string,family:4|6}>()
  const remaining=()=>Math.min(5000,options.deadline-Date.now())
  for(const endpoint of new Set(endpoints)) {
    const url=new URL(endpoint),hostname=url.hostname.replace(/^\[|\]$/g,''),loopback=options.allowLoopbackTest===true&&['127.0.0.1','::1'].includes(hostname)
    if((url.protocol!=='https:'&&!(loopback&&url.protocol==='http:'))||url.username||url.password||url.hash||url.search||remaining()<=0) throw Error('UNSAFE_IDP_ENDPOINT')
    let timer:ReturnType<typeof setTimeout>|undefined
    const addresses=await Promise.race([(options.lookup??lookupDns)(hostname,{all:true,verbatim:true}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('IDP_DNS_TIMEOUT')),remaining())})]).finally(()=>clearTimeout(timer))
    if(!addresses.length||addresses.length>32||addresses.some(a=>!isPublicFederationAddress(a.address)&&!(loopback&&['127.0.0.1','::1'].includes(a.address))))throw Error('UNSAFE_IDP_ENDPOINT')
    const first=addresses[0]!; if(first.family!==4&&first.family!==6)throw Error('UNSAFE_IDP_ENDPOINT')
    approved.set(url.href,{url,address:first.address,family:first.family})
  }
  let requests=0
  return async (endpoint:string,init:RequestInit,maxResponseBytes:number):Promise<Response> => {
    const target=approved.get(endpoint),method=init.method?.toUpperCase()??'GET'
    if(!target||!['GET','POST'].includes(method)||++requests>4||!Number.isSafeInteger(maxResponseBytes)||maxResponseBytes<1||maxResponseBytes>65536||remaining()<=0||options.signal?.aborted)throw Error('IDP_TRANSPORT_DENIED')
    if(init.body!==undefined&&init.body!==null&&typeof init.body!=='string'&&!(init.body instanceof URLSearchParams))throw Error('IDP_BODY_INVALID')
    const body=init.body==null?undefined:String(init.body)
    if(body!==undefined&&(method!=='POST'||Buffer.byteLength(body)>16384))throw Error('IDP_BODY_INVALID')
    const headers=new Headers(init.headers),out:Record<string,string>={}
    for(const [key,value] of headers){if(!['accept','authorization','content-type','user-agent'].includes(key))throw Error('IDP_HEADER_INVALID');out[key]=value}
    return await new Promise<Response>((resolve,reject)=>{
      const request=(target.url.protocol==='https:'?httpsRequest:httpRequest)(target.url,{method,headers:out,agent:false,
        lookup:((_hostname:unknown,settings:unknown,callback:Function)=>{
          // Node can request an array when automatic family selection is enabled.
          if(settings&&typeof settings==='object'&&'all' in settings&&settings.all)callback(null,[{address:target.address,family:target.family}]);else callback(null,target.address,target.family)
        }) as import('node:net').LookupFunction,
      },response=>{
        if((response.statusCode??0)<200||(response.statusCode??0)>=300){response.destroy();reject(Error('IDP_STATUS_INVALID'));return}
        const chunks:Buffer[]=[];let size=0
        response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxResponseBytes){response.destroy(Error('IDP_RESPONSE_TOO_LARGE'));return}chunks.push(chunk)})
        response.on('error',reject);response.on('end',()=>{
          const outputHeaders=new Headers(); for(const [key,value] of Object.entries(response.headers)){if(typeof value==='string')outputHeaders.set(key,value)}
          resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:outputHeaders}))
        })
      })
      const cancel=()=>request.destroy(Error('IDP_TIMEOUT'))
      const timer=setTimeout(cancel,remaining());options.signal?.addEventListener('abort',cancel,{once:true});init.signal?.addEventListener('abort',cancel,{once:true})
      request.on('error',reject);request.on('close',()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',cancel);init.signal?.removeEventListener('abort',cancel)})
      if(options.signal?.aborted||init.signal?.aborted)cancel();else request.end(body)
    })
  }
}
