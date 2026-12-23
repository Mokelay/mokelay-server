import { createSocket } from 'node:dgram'

/** A real loopback TXT resolver. Missing names return NXDOMAIN; null answers
 * deliberately time out. Hooks pause a reply to exercise commit-time races. */
export async function startControlledDns() {
 const socket=createSocket('udp4'),answers=new Map<string,string[]|null>(),queries:string[]=[]
 const control:{beforeReply?:(name:string)=>Promise<void>}={}
 socket.on('message',async(message,remote)=>{
  let offset=12;const labels:string[]=[]
  while(message[offset]){const length=message[offset++]!;labels.push(message.subarray(offset,offset+length).toString());offset+=length}offset+=5
  const name=labels.join('.');queries.push(name)
  await control.beforeReply?.(name)
  const values=answers.get(name);if(values===null)return
  const header=Buffer.from(message.subarray(0,12));header.writeUInt16BE(values?0x8180:0x8183,2);header.writeUInt16BE(values?.length??0,6);header.writeUInt16BE(0,8);header.writeUInt16BE(0,10)
  const records:Buffer[]=[]
  for(const value of values??[]){const bytes=Buffer.from(value),chunks:Buffer[]=[];for(let at=0;at<bytes.length;at+=200){const chunk=bytes.subarray(at,at+200);chunks.push(Buffer.from([chunk.length]),chunk)}if(!chunks.length)chunks.push(Buffer.from([0]));const body=Buffer.concat(chunks),fixed=Buffer.alloc(12);fixed.writeUInt16BE(0xc00c,0);fixed.writeUInt16BE(16,2);fixed.writeUInt16BE(1,4);fixed.writeUInt32BE(30,6);fixed.writeUInt16BE(body.length,10);records.push(fixed,body)}
  socket.send(Buffer.concat([header,message.subarray(12,offset),...records]),remote.port,remote.address)
 })
 await new Promise<void>(done=>socket.bind(0,'127.0.0.1',done))
 return{address:'127.0.0.1:'+socket.address().port,answers,queries,control,close:()=>new Promise<void>(done=>socket.close(()=>done()))}
}
