import { execFileSync } from 'node:child_process'
import { mkdtempSync,readFileSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { SignedXml } from 'xml-crypto'

/** Actual private test IdP: signs both the consumed assertion and its envelope. */
export function createSamlIssuer(){
 const directory=mkdtempSync(join(tmpdir(),'lark-saml-issuer-'))
 try{
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-keyout',join(directory,'key.pem'),'-out',join(directory,'cert.pem'),'-days','1','-nodes','-subj','/CN=controlled-lark-saml'],{stdio:'ignore'})
  const key=readFileSync(join(directory,'key.pem')),certificate=readFileSync(join(directory,'cert.pem'),'utf8')
  const x=(value:string)=>value.replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&apos;','"':'&quot;'}[c]!))
  function sign(xml:string,local:string){
   const xpath=`//*[local-name(.)='${local}']`,signature=new SignedXml({privateKey:key,publicCert:certificate,signatureAlgorithm:'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',canonicalizationAlgorithm:'http://www.w3.org/2001/10/xml-exc-c14n#'})
   signature.addReference({xpath,transforms:['http://www.w3.org/2000/09/xmldsig#enveloped-signature','http://www.w3.org/2001/10/xml-exc-c14n#'],digestAlgorithm:'http://www.w3.org/2001/04/xmlenc#sha256'})
   signature.computeSignature(xml,{location:{reference:xpath+"/*[local-name(.)='Issuer']",action:'after'}});return signature.getSignedXml()
  }
  function response(input:{issuer:string,audience:string,recipient:string,requestId:string,subject:string,assertionId?:string,authTime?:string,expires?:string}){
   const now=new Date().toISOString(),expiry=input.expires??new Date(Date.now()+240000).toISOString(),before=new Date(Date.now()-5000).toISOString()
   const xml=`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}" Destination="${x(input.recipient)}" InResponseTo="${x(input.requestId)}"><saml:Issuer>${x(input.issuer)}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><saml:Assertion ID="${x(input.assertionId??'_'+randomUUID())}" Version="2.0" IssueInstant="${now}"><saml:Issuer>${x(input.issuer)}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${x(input.subject)}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${x(input.requestId)}" NotOnOrAfter="${x(expiry)}" Recipient="${x(input.recipient)}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${before}" NotOnOrAfter="${x(expiry)}"><saml:AudienceRestriction><saml:Audience>${x(input.audience)}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${x(input.authTime??now)}" SessionIndex="controlled-signed-session"><saml:AuthnContext><saml:AuthnContextClassRef>urn:test:mfa</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement></saml:Assertion></samlp:Response>`
   return sign(sign(xml,'Assertion'),'Response')
  }
  return{certificate,response,close:()=>rmSync(directory,{recursive:true,force:true})}
 }catch(error){rmSync(directory,{recursive:true,force:true});throw error}
}
