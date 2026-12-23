import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { fileCandidateSweepCapabilities as sweepCapabilities } from '../../server/utils/lark/file-candidate-sweep-capabilities'
export { fileCandidateSweepCapabilities as sweepCapabilities } from '../../server/utils/lark/file-candidate-sweep-capabilities'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
export async function candidateSweepRelease(){
 const directory=resolve('server/assets/lark'),files:Record<string,string>={},assets:any[]=[]
 const paths=[
  "apis/fragment/platformjobs__file_candidate_sweep.json",
  "apis/fragment/platformjobs__file_candidate_sweep_child_frame.json",
  "apis/fragment/platformjobs__file_candidate_sweep_frame.json",
  "apis/fragment/platformjobs__file_candidate_sweep_next.json",
  "apis/fragment/platformjobs__file_candidate_sweep_recheck.json",
  "apis/fragment/platformjobs__file_candidate_sweep_root_frame.json",
  "contracts/files/candidate-sweep.job.json",
  "jobs/files.candidate_sweep.json"
]
 for(const key of paths){const raw=await readFile(resolve(directory,key),'utf8'),value=JSON.parse(raw);files[key]=raw;assets.push({path:key,kind:key.startsWith('apis/')?'fragment':key.startsWith('jobs/')?'job':'contract',module:'platformjobs',...(value.uuid?{uuid:value.uuid}:{}),sha256:assetDigest(raw)})}
 const runtime:OrchestrationHandlerOptions={resolveCapabilities:sweepCapabilities,limits:{maxItems:100,maxSteps:20000,maxDepth:20}}
 const release=await loadApplicationRelease({schemaVersion:1,application:'lark',releaseId:'candidate-sweep-candidate',status:'published',http:[],assets},async path=>files[path]!,runtime)
 return{release,runtime,files}
}
