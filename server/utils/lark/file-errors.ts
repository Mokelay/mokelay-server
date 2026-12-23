import type { H3Event } from 'h3'
import { setResponseHeader,setResponseStatus } from 'h3'
import { moduleError,toMokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'
import { BinaryTransportError } from '../binary-transport'

export const fileErrors={
 SESSION_REVOKED:{statusCode:401,message:'会话已失效。'},
 FILE_UNAVAILABLE:{statusCode:404,message:'文件不存在或当前不可访问。'},
 VALIDATION:{statusCode:422,message:'文件字段、用途、摘要或目标无效。'},
 FILE_LIMIT_EXCEEDED:{statusCode:422,message:'超出目标业务的文件限制。'},
 FILE_NOT_READY:{statusCode:409,message:'文件尚未上传完成、扫描通过或处理完毕。'},
 FILE_REJECTED:{statusCode:422,message:'文件扫描或内容检查失败。'},
 UPLOAD_EXPIRED:{statusCode:410,message:'上传意图已到期。'},
 IDEMPOTENCY_CONFLICT:{statusCode:409,message:'同一请求键对应的内容不同。'},
 VERSION_CONFLICT:{statusCode:409,message:'文件、上传意图或扫描版本已改变。'},
 SERVICE_FORBIDDEN:{statusCode:403,message:'服务身份没有获得当前操作权限。'},
 RANGE_NOT_SATISFIABLE:{statusCode:416,message:'不支持该字节范围。'},
 RATE_LIMITED:{statusCode:429,message:'请求或存储额度受限。'},
 FILE_STORAGE_UNAVAILABLE:{statusCode:503,message:'私有文件存储暂不可用，请稍后重试。'},
}as const

/** Protocol endpoints retain their real HTTP failures. A partially transmitted
 * body must terminate; it can never be replaced by a JSON success envelope. */
export function failLarkFileProtocol(event:H3Event,error:unknown,authorizedSize?:number,errorMap:Record<string,string>={}){
 if(event.node.res.headersSent){event.node.res.destroy();return}
 if(event.method==='PUT'){event.node.req.pause();setResponseHeader(event,'Connection','close')}
 let status:number|undefined
 if(error instanceof BinaryTransportError){
  status=error.statusCode
  error=moduleError(error.code==='RANGE_NOT_SATISFIABLE'?'RANGE_NOT_SATISFIABLE':'VALIDATION',
   error.code==='RANGE_NOT_SATISFIABLE'?fileErrors.RANGE_NOT_SATISFIABLE:{...fileErrors.VALIDATION,statusCode:status})
 }
 const response=toMokelayErrorResponse(error)
 status=response.error.code==='INTERNAL_ERROR'?500:status??(error as{statusCode?:number}|null)?.statusCode??500
 if(!Number.isInteger(status)||status<400||status>599)status=500
 setResponseStatus(event,status);setResponseHeader(event,'Cache-Control','private, no-store')
 if(status===416&&typeof authorizedSize==='number'&&Number.isSafeInteger(authorizedSize)&&authorizedSize>=0&&authorizedSize<=104857600)setResponseHeader(event,'Content-Range','bytes */'+authorizedSize)
 return{...response,error:{...response.error,code:errorMap[response.error.code]??response.error.code}}
}
