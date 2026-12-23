import { expect, it } from 'vitest'
import { larkContactsAdapters } from '../../server/utils/lark/contacts-adapters'
it('advertises only explicitly registered relative app routes and returns no arbitrary configuration fields',()=>{
 expect(larkContactsAdapters('')).toEqual([])
 expect(larkContactsAdapters(JSON.stringify([{kind:'helpdesk',key:'it-support',path:'/helpdesks/it?mode=chat'}]))).toEqual([{kind:'helpdesk',key:'it-support',path:'/helpdesks/it?mode=chat'}])
})
it('rejects ambiguous registrations, external redirects, traversal and untrusted extra settings',()=>{
 const row={kind:'helpdesk',key:'it-support',path:'/helpdesks/it'}
 for(const path of ['https://remote.test/x','//remote.test/x','/\\remote.test/x','/x/../y','/%2e%2e/y','/%2f%2fremote.test','/x#fragment','/x\ny'])expect(()=>larkContactsAdapters(JSON.stringify([{...row,path}]))).toThrow()
 for(const records of [[row,row],[{...row,token:'not-public'}],[{...row,kind:'unknown'}],[{...row,key:''}],[{...row,kind:'call'}],{},Array.from({length:101},(_,i)=>({...row,key:'desk-'+i}))])expect(()=>larkContactsAdapters(JSON.stringify(records))).toThrow()
 expect(()=>larkContactsAdapters('{')).toThrow()
 expect(()=>larkContactsAdapters(' '.repeat(65537))).toThrow()
})

it('accepts explicitly registered message and group routes without enabling missing backend capabilities',()=>{
 for(const kind of ['message','group']){const row={kind,key:'default',path:'/messenger'};expect(larkContactsAdapters(JSON.stringify([row]))).toEqual([row]);expect(()=>larkContactsAdapters(JSON.stringify([{...row,key:'unregistered'}]))).toThrow()}
})
