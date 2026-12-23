import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { messengerMediaErrors } from './messenger-media-provider'
import { fileErrors } from './file-errors'
import { fileScanErrors } from './file-scanner'

const denied:CapabilityPolicy=Object.freeze({blocks:[],modules:[],datasources:{}})
// Static dependency grants generated from the reviewed media command closure.
// No request or mutable DSL asset participates in permission calculation.
const grants={
  "reserve": {
    "messenger": {
      "blocks": [
        "assert",
        "executeFragment",
        "read"
      ],
      "modules": [
        "files",
        "messenger",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.msg_conversation",
        "feishu_admin.msg_upload",
        "feishu_admin.tenant"
      ],
      "write": [
        "feishu_admin.msg_upload"
      ],
      "functions": [],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE"
      ],
      "routingFragments": []
    },
    "platformjobs": {
      "blocks": [
        "assert",
        "callDbFunction",
        "create",
        "executeFragment",
        "randomId",
        "read"
      ],
      "modules": [
        "files",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.platform_job"
      ],
      "write": [
        "feishu_admin.platform_job"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE"
      ],
      "routingFragments": []
    },
    "files": {
      "blocks": [
        "assert",
        "callDbFunction",
        "create",
        "executeFragment",
        "randomId",
        "read"
      ],
      "modules": [
        "files",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "write": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "POLICY_UNAVAILABLE"
      ],
      "routingFragments": []
    }
  },
  "prepare": {
    "messenger": {
      "blocks": [
        "assert",
        "executeFragment",
        "httpRequest"
      ],
      "modules": [
        "files",
        "messenger",
        "platformjobs"
      ],
      "read": [],
      "write": [],
      "functions": [],
      "writeFunctions": [],
      "errors": [
        "MEDIA_RESULT_INVALID",
        "MEDIA_UNAVAILABLE"
      ],
      "routingFragments": []
    },
    "platformjobs": {
      "blocks": [
        "assert",
        "callDbFunction",
        "executeFragment",
        "read"
      ],
      "modules": [
        "files",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.platform_job"
      ],
      "write": [],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE"
      ],
      "routingFragments": []
    },
    "files": {
      "blocks": [
        "assert",
        "callDbFunction",
        "executeFragment",
        "read",
        "secretCrypto"
      ],
      "modules": [
        "files",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "write": [],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE",
        "POLICY_UNAVAILABLE"
      ],
      "routingFragments": []
    }
  },
  "commit": {
    "messenger": {
      "blocks": [
        "assert",
        "callDbFunction",
        "create",
        "executeFragment",
        "randomId",
        "read",
        "update"
      ],
      "modules": [
        "audit",
        "files",
        "messenger",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.msg_conversation",
        "feishu_admin.msg_media_variant",
        "feishu_admin.msg_upload",
        "feishu_admin.tenant"
      ],
      "write": [
        "feishu_admin.msg_media_variant",
        "feishu_admin.msg_upload"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE"
      ],
      "routingFragments": []
    },
    "platformjobs": {
      "blocks": [
        "assert",
        "callDbFunction",
        "create",
        "executeFragment",
        "randomId",
        "read",
        "upsert"
      ],
      "modules": [
        "files",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.outbox_event",
        "feishu_admin.platform_job"
      ],
      "write": [
        "feishu_admin.outbox_event",
        "feishu_admin.platform_job"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE"
      ],
      "routingFragments": []
    },
    "files": {
      "blocks": [
        "assert",
        "callDbFunction",
        "executeFragment",
        "read",
        "update"
      ],
      "modules": [
        "files",
        "platformadministration",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "write": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_LIMIT_EXCEEDED",
        "FILE_SCAN_OBSOLETE",
        "POLICY_UNAVAILABLE",
        "VERSION_CONFLICT"
      ],
      "routingFragments": []
    },
    "platformadministration": {
      "blocks": [
        "aggregate",
        "assert",
        "create",
        "executeFragment",
        "page",
        "read",
        "update"
      ],
      "modules": [
        "files",
        "organization",
        "platformadministration"
      ],
      "read": [
        "feishu_admin.file_reference",
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.member",
        "feishu_admin.quota_reservation",
        "feishu_admin.quota_rule",
        "feishu_admin.stored_object"
      ],
      "write": [
        "feishu_admin.quota_reservation",
        "feishu_admin.quota_rule"
      ],
      "functions": [],
      "writeFunctions": [],
      "errors": [
        "FILE_LIMIT_EXCEEDED",
        "FILE_NOT_READY",
        "FILE_SCAN_OBSOLETE",
        "FILE_UNAVAILABLE",
        "IDEMPOTENCY_CONFLICT",
        "POLICY_UNAVAILABLE",
        "QUOTA_EXCEEDED",
        "QUOTA_RULE_AMBIGUOUS",
        "UPLOAD_EXPIRED",
        "VALIDATION",
        "VERSION_CONFLICT"
      ],
      "routingFragments": []
    },
    "organization": {
      "blocks": [
        "assert",
        "executeFragment",
        "page",
        "read",
        "treeQuery"
      ],
      "modules": [
        "organization"
      ],
      "read": [
        "feishu_admin.department",
        "feishu_admin.member_department",
        "feishu_admin.scope_department",
        "feishu_admin.scope_group",
        "feishu_admin.scope_member",
        "feishu_admin.scope_set",
        "feishu_admin.tenant",
        "feishu_admin.user_group",
        "feishu_admin.user_group_member"
      ],
      "write": [],
      "functions": [],
      "writeFunctions": [],
      "errors": [
        "ACCOUNT_OUTSIDE_PROOF",
        "POLICY_UNAVAILABLE"
      ],
      "routingFragments": []
    },
    "audit": {
      "blocks": [
        "create"
      ],
      "modules": [
        "audit"
      ],
      "read": [],
      "write": [
        "feishu_admin.audit_event"
      ],
      "functions": [],
      "writeFunctions": [],
      "errors": [],
      "routingFragments": []
    }
  },
  "callback": {
    "messenger": {
      "blocks": [
        "assert",
        "callDbFunction",
        "create",
        "executeFragment",
        "httpRequest",
        "randomId",
        "read",
        "update"
      ],
      "modules": [
        "audit",
        "files",
        "messenger",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.msg_conversation",
        "feishu_admin.msg_media_variant",
        "feishu_admin.msg_upload",
        "feishu_admin.tenant"
      ],
      "write": [
        "feishu_admin.msg_media_variant",
        "feishu_admin.msg_upload"
      ],
      "functions": [
        "feishu_admin.current_database_time",
        "feishu_admin.resolve_file_media_owner"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "JOB_RECEIPT_CONFLICT",
        "MEDIA_OBSOLETE",
        "MEDIA_RESULT_INVALID",
        "MEDIA_UNAVAILABLE"
      ],
      "routingFragments": [
        "messenger__media_route"
      ]
    },
    "platformjobs": {
      "blocks": [
        "assert",
        "callDbFunction",
        "create",
        "executeFragment",
        "randomId",
        "read",
        "update",
        "upsert"
      ],
      "modules": [
        "files",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.outbox_event",
        "feishu_admin.platform_consumer_receipt",
        "feishu_admin.platform_job"
      ],
      "write": [
        "feishu_admin.outbox_event",
        "feishu_admin.platform_consumer_receipt",
        "feishu_admin.platform_job"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE"
      ],
      "routingFragments": []
    },
    "files": {
      "blocks": [
        "assert",
        "callDbFunction",
        "executeFragment",
        "read",
        "secretCrypto",
        "update"
      ],
      "modules": [
        "files",
        "platformadministration",
        "platformjobs"
      ],
      "read": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "write": [
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.stored_object"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ],
      "writeFunctions": [],
      "errors": [
        "FILE_LIMIT_EXCEEDED",
        "FILE_SCAN_OBSOLETE",
        "MEDIA_OBSOLETE",
        "POLICY_UNAVAILABLE",
        "VERSION_CONFLICT"
      ],
      "routingFragments": []
    },
    "platformadministration": {
      "blocks": [
        "aggregate",
        "assert",
        "create",
        "executeFragment",
        "page",
        "read",
        "update"
      ],
      "modules": [
        "files",
        "organization",
        "platformadministration"
      ],
      "read": [
        "feishu_admin.file_reference",
        "feishu_admin.file_upload",
        "feishu_admin.managed_resource",
        "feishu_admin.member",
        "feishu_admin.quota_reservation",
        "feishu_admin.quota_rule",
        "feishu_admin.stored_object"
      ],
      "write": [
        "feishu_admin.quota_reservation",
        "feishu_admin.quota_rule"
      ],
      "functions": [],
      "writeFunctions": [],
      "errors": [
        "FILE_LIMIT_EXCEEDED",
        "FILE_NOT_READY",
        "FILE_SCAN_OBSOLETE",
        "FILE_UNAVAILABLE",
        "IDEMPOTENCY_CONFLICT",
        "POLICY_UNAVAILABLE",
        "QUOTA_EXCEEDED",
        "QUOTA_RULE_AMBIGUOUS",
        "UPLOAD_EXPIRED",
        "VALIDATION",
        "VERSION_CONFLICT"
      ],
      "routingFragments": []
    },
    "organization": {
      "blocks": [
        "assert",
        "executeFragment",
        "page",
        "read",
        "treeQuery"
      ],
      "modules": [
        "organization"
      ],
      "read": [
        "feishu_admin.department",
        "feishu_admin.member_department",
        "feishu_admin.scope_department",
        "feishu_admin.scope_group",
        "feishu_admin.scope_member",
        "feishu_admin.scope_set",
        "feishu_admin.tenant",
        "feishu_admin.user_group",
        "feishu_admin.user_group_member"
      ],
      "write": [],
      "functions": [],
      "writeFunctions": [],
      "errors": [
        "ACCOUNT_OUTSIDE_PROOF",
        "POLICY_UNAVAILABLE"
      ],
      "routingFragments": []
    },
    "audit": {
      "blocks": [
        "create"
      ],
      "modules": [
        "audit"
      ],
      "read": [],
      "write": [
        "feishu_admin.audit_event"
      ],
      "functions": [],
      "writeFunctions": [],
      "errors": [],
      "routingFragments": []
    }
  }
} as const

const errors={...fileErrors,...fileScanErrors,...messengerMediaErrors,
 JOB_RECEIPT_CONFLICT:{statusCode:409,message:'已登记的视频处理结果与本次结果不同。'},
 QUOTA_EXCEEDED:{statusCode:409,message:'文件字节数超出当前共享配额。'},
 QUOTA_RULE_AMBIGUOUS:{statusCode:409,message:'存在同优先级的冲突配额规则。'},
 POLICY_UNAVAILABLE:{statusCode:409,message:'当前文件配额策略不可用。'},
 RESOURCE_NOT_FOUND:{statusCode:404,message:'资源不可用。'},
 ACCOUNT_OUTSIDE_PROOF:{statusCode:403,message:'文件属主不在当前授权范围。'},
}
/** Dedicated registered media Worker or mTLS callback; never normal members. */
export function resolveMessengerMediaCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy|undefined {
 const job=context?.job?.kind==='messenger.media',service=context?.service?.binding==='messenger.media.result'
 if(!job&&!service)return undefined
 const scope=context!.databaseScope
 if(context!.browser||context!.staff||context!.operator||context!.protocol||context!.principal?.accountId||context!.principal?.memberId
  ||scope?.authFlow||scope?.subject||scope?.staff||scope?.operator)return denied
 let phase:keyof typeof grants
 if(job){
  if(context!.entrypoint!=='worker'||context!.service||scope?.worker!==true||scope.service||scope.routingTenantId
   ||(context!.job!.workerRole??'default')!=='default'||!['reserve','prepare','commit'].includes(context!.job!.phase??'')
   ||(!context!.principal?.tenantId&&context!.job!.owner!=='preflight'))return denied
  phase=context!.job!.phase as 'reserve'|'prepare'|'commit'
 }else{
  if(context!.entrypoint!=='http'||context!.service?.authentication!=='mtls'||scope?.service!=='mtls'||scope.worker||context!.principal||context!.job)return denied
  phase='callback'
 }
 const definitions=grants[phase] as Record<string,{blocks:readonly string[],modules:readonly string[],read:readonly string[],write:readonly string[],functions:readonly string[],writeFunctions:readonly string[],routingFragments:readonly string[]}>
 const g=definitions[module]
 if(!g)return denied
 return {errors,blocks:g.blocks,modules:g.modules,routingFragments:g.routingFragments,
  datasources:{Lark:{read:g.read,write:g.write,functions:g.functions,writeFunctions:g.writeFunctions}}}
}
