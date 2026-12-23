import type { IncomingMessage } from 'node:http'
import type { StaffProof } from './staff-jwt'
import { verifyWorkforceRequest, type StaffTokenIntrospection } from './workforce-request'

/** Reject ambiguous transport credentials before verifying the pinned provider. */
export async function verifyStaffRequest(request: IncomingMessage,
  verify: (authorization: string) => Promise<StaffProof>, introspect: StaffTokenIntrospection,
  allowedOrigins: readonly string[] = [], signal?: AbortSignal): Promise<StaffProof> {
  const protectedHeaders=new Set(['authorization','cookie','origin','x-account-context','x-verified-staff','x-staff-id','x-staff-subject'])
  const counts=new Map<string,number>()
  for(let i=0;i<request.rawHeaders.length;i+=2){const key=request.rawHeaders[i]!.toLowerCase();counts.set(key,(counts.get(key)??0)+1)}
  if([...counts].some(([key,count])=>protectedHeaders.has(key)&&count>1))throw new Error('INVALID_STAFF_PROOF')
  const headers:Record<string,string|undefined>={}
  for(const key of protectedHeaders){const value=request.headers[key];if(Array.isArray(value))throw new Error('INVALID_STAFF_PROOF');headers[key]=value}
  return verifyWorkforceRequest(headers,verify,introspect,allowedOrigins,signal)
}
