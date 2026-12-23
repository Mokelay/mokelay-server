import type { H3Event } from 'h3'
import { setResponseHeader, setResponseStatus } from 'h3'
export type ProtocolRequestPolicy = Readonly<{ method:'GET'|'POST', encoding:'query'|'form', maxBytes:number, fields:readonly string[], required:readonly string[] }>
/** Bounded parser before DSL. Reject duplicate fields instead of accepting the
 * framework's last value, and preserve the checked form for H3 request binding. */
export async function prepareProtocolRequest(event:H3Event,policy:ProtocolRequestPolicy):Promise<Record<string,string>>{
 if(event.method!==policy.method||event.node.req.headers['content-encoding'])throw Error('PROTOCOL_REQUEST_INVALID')
 let text:string
 if(policy.encoding==='query'){
  text=(event.node.req.url??'').split('?').slice(1).join('?')
  if(Buffer.byteLength(text)>policy.maxBytes||event.node.req.headers['transfer-encoding']||Number(event.node.req.headers['content-length']??0)!==0)throw Error('PROTOCOL_REQUEST_INVALID')
 }else{
  if((event.node.req.url??'').includes('?')||!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(event.node.req.headers['content-type']??''))throw Error('PROTOCOL_REQUEST_INVALID')
  const declared=event.node.req.headers['content-length'];if(declared!==undefined&&(!/^\d+$/.test(declared)||Number(declared)>policy.maxBytes))throw Error('PROTOCOL_REQUEST_INVALID')
  const buffer=await new Promise<Buffer>((resolve,reject)=>{
   const chunks:Buffer[]=[];let size=0,settled=false
   const clean=()=>{clearTimeout(timer);event.node.req.off('data',data);event.node.req.off('end',end);event.node.req.off('error',fail);event.node.req.off('aborted',aborted)}
   const fail=(error:Error)=>{if(settled)return;settled=true;clean();event.node.req.pause();setResponseHeader(event,'Connection','close');reject(error)}
   const aborted=()=>fail(Error('PROTOCOL_REQUEST_ABORTED'))
   const data=(chunk:Buffer)=>{size+=chunk.length;if(size>policy.maxBytes){fail(Error('PROTOCOL_REQUEST_TOO_LARGE'));return}chunks.push(chunk)}
   const end=()=>{if(settled)return;settled=true;clean();resolve(Buffer.concat(chunks))}
   const timer=setTimeout(()=>fail(Error('PROTOCOL_REQUEST_TIMEOUT')),5000)
   event.node.req.on('data',data);event.node.req.once('end',end);event.node.req.once('error',fail);event.node.req.once('aborted',aborted)
  })
  text=new TextDecoder('utf-8',{fatal:true}).decode(buffer)
  // H3's typed body cache avoids a second read of the consumed stream. Tests
  // exercise the real adapter and the subsequent executeApiJson body binding.
  event._requestBody=text
 }
 if(/%(?![0-9a-f]{2})/i.test(text))throw Error('PROTOCOL_REQUEST_INVALID')
 // decodeURIComponent rejects malformed UTF-8 instead of replacing it with U+FFFD.
 for(const field of text.split('&')){const separator=field.indexOf('=');decodeURIComponent((separator<0?field:field.slice(0,separator)).replace(/\+/g,' '));decodeURIComponent((separator<0?'':field.slice(separator+1)).replace(/\+/g,' '))}
 const values=new URLSearchParams(text),result:Record<string,string>=Object.create(null)
 for(const [key,value] of values){if(!policy.fields.includes(key)||Object.hasOwn(result,key)||!value)throw Error('PROTOCOL_REQUEST_INVALID');result[key]=value}
 if(policy.required.some(key=>!result[key]))throw Error('PROTOCOL_REQUEST_INVALID')
 return result
}
export function finishProtocolRedirect(event:H3Event,location:string){
 if(!/^\/(?!\/)[A-Za-z0-9/_-]+$/.test(location))throw Error('PROTOCOL_REDIRECT_INVALID')
 setResponseStatus(event,303);setResponseHeader(event,'Location',location);setResponseHeader(event,'Cache-Control','no-store');setResponseHeader(event,'Referrer-Policy','no-referrer');setResponseHeader(event,'Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'")
 return ''
}
