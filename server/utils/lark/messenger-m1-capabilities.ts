import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
const extension: CapabilityPolicy = {
  "blocks": [
    "read",
    "list",
    "page",
    "aggregate",
    "count",
    "create",
    "update",
    "upsert",
    "callDbFunction",
    "assert",
    "executeFragment",
    "secretCrypto",
    "randomId",
    "currentTime"
  ],
  "modules": [
    "messenger",
    "auth",
    "contacts",
    "organization"
  ],
  "errors": {
    "TENANT_FROZEN": {
      "statusCode": 403,
      "message": "关联企业当前不可用。"
    },
    "CURSOR_INVALID": {
      "statusCode": 400,
      "message": "会话游标已失效或与当前身份、筛选条件不一致。"
    },
    "OPERATION_IN_PROGRESS": {
      "statusCode": 409,
      "message": "同一请求正在处理。"
    }
  },
  "datasources": {
    "Lark": {
      // Snapshot rows are immutable after creation. Other Messenger features
      // need delete, but only the dedicated cleanup Worker may delete here.
      "writeBlocksByTable": {
        "feishu_admin.msg_list_snapshot": ["create"],
        "feishu_admin.msg_list_snapshot_item": ["create"]
      },
      "read": [
        "feishu_admin.msg_list_snapshot",
        "feishu_admin.msg_list_snapshot_item",
        "feishu_admin.msg_conversation",
        "feishu_admin.msg_participant",
        "feishu_admin.msg_membership_epoch",
        "feishu_admin.msg_personal_state",
        "feishu_admin.msg_event",
        "feishu_admin.msg_account_sync_state",
        "feishu_admin.msg_account_event",
        "feishu_admin.msg_account_conversation",
        "feishu_admin.msg_audit",
        "feishu_admin.msg_group_origin",
        "feishu_admin.msg_idempotency",
        "feishu_admin.msg_policy",
        "feishu_admin.msg_message",
        "feishu_admin.msg_read_range",
        "feishu_admin.msg_hidden",
        "feishu_admin.msg_label",
        "feishu_admin.msg_label_conversation"
      ],
      "write": [
        "feishu_admin.msg_list_snapshot",
        "feishu_admin.msg_list_snapshot_item",
        "feishu_admin.msg_conversation",
        "feishu_admin.msg_participant",
        "feishu_admin.msg_membership_epoch",
        "feishu_admin.msg_personal_state",
        "feishu_admin.msg_event",
        "feishu_admin.msg_account_sync_state",
        "feishu_admin.msg_account_event",
        "feishu_admin.msg_account_conversation",
        "feishu_admin.msg_audit",
        "feishu_admin.msg_group_origin",
        "feishu_admin.msg_idempotency"
      ],
      "functions": [
        "feishu_admin.current_database_time"
      ]
    }
  },
  "readScopes": {
    "messenger__prospective_subject": {
      "fragments": [
        "organization__messenger_subject_facts",
        "messenger__files_subject_group_access",
        "messenger__files_subject_direct_access",
        "contacts__messenger_group_eligibility"
      ],
      "blocks": [
        "read",
        "page",
        "treeQuery",
        "assert",
        "executeFragment"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.ct_directory_policy",
            "feishu_admin.ct_preferences",
            "feishu_admin.ct_visibility_rule",
            "feishu_admin.department",
            "feishu_admin.member_department",
            "feishu_admin.msg_policy",
            "feishu_admin.scope_department",
            "feishu_admin.scope_group",
            "feishu_admin.scope_member",
            "feishu_admin.scope_set",
            "feishu_admin.user_group",
            "feishu_admin.user_group_member",
            "feishu_admin.tenant",
            "feishu_admin.member",
            "feishu_admin.tenant_account"
          ],
          "functions": []
        }
      }
    },
    "messenger__creation_actor_subject": {
      "fragments": [
        "organization__messenger_subject_facts",
        "messenger__files_subject_group_access",
        "messenger__files_subject_direct_access",
        "contacts__messenger_group_eligibility"
      ],
      "blocks": [
        "read",
        "page",
        "treeQuery",
        "assert",
        "executeFragment"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.ct_directory_policy",
            "feishu_admin.ct_preferences",
            "feishu_admin.ct_visibility_rule",
            "feishu_admin.department",
            "feishu_admin.member_department",
            "feishu_admin.msg_policy",
            "feishu_admin.scope_department",
            "feishu_admin.scope_group",
            "feishu_admin.scope_member",
            "feishu_admin.scope_set",
            "feishu_admin.user_group",
            "feishu_admin.user_group_member",
            "feishu_admin.tenant",
            "feishu_admin.member",
            "feishu_admin.tenant_account"
          ],
          "functions": []
        }
      }
    },
    "messenger__conversation_subject": {
      "fragments": [
        "organization__messenger_participant_label",
        "messenger__policy_subject"
      ],
      "blocks": [
        "read",
        "assert"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.member",
            "feishu_admin.tenant",
            "feishu_admin.msg_policy"
          ],
          "functions": []
        }
      }
    }
  },
  "writeScopes": {
    "messenger__prospective_subject": {
      "fragments": [
        "organization__messenger_subject_tenant_state"
      ],
      "blocks": [
        "read",
        "assert"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.tenant"
          ],
          "write": [
            "feishu_admin.tenant"
          ],
          "functions": []
        }
      }
    },
    "messenger__prospective_plan_subject": {
      "fragments": [
        "organization__messenger_subject_tenant_state"
      ],
      "blocks": [
        "read",
        "assert"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.tenant"
          ],
          "write": [
            "feishu_admin.tenant"
          ],
          "functions": []
        }
      }
    },
    "messenger__conversation_subject": {
      "fragments": [
        "organization__messenger_subject_tenant_state"
      ],
      "blocks": [
        "read",
        "assert"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.tenant"
          ],
          "write": [
            "feishu_admin.tenant"
          ],
          "functions": []
        }
      }
    },
    "messenger__projection_subject": {
      "fragments": [
        "messenger__project_membership_source"
      ],
      "blocks": [
        "read",
        "upsert",
        "create",
        "update",
        "assert",
        "executeFragment",
        "currentTime",
        "randomId"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.msg_conversation",
            "feishu_admin.msg_participant",
            "feishu_admin.msg_event",
            "feishu_admin.msg_account_sync_state",
            "feishu_admin.msg_account_event",
            "feishu_admin.msg_account_conversation"
          ],
          "write": [
            "feishu_admin.msg_account_sync_state",
            "feishu_admin.msg_account_event",
            "feishu_admin.msg_account_conversation"
          ],
          "functions": []
        }
      }
    },
    "messenger__initial_projection_scope": {
      "partition": "tenant",
      "fragments": [
        "messenger__initial_projection_local"
      ],
      "blocks": [
        "read",
        "list",
        "upsert",
        "create",
        "update",
        "assert",
        "executeFragment",
        "currentTime",
        "randomId"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "feishu_admin.msg_conversation",
            "feishu_admin.msg_participant",
            "feishu_admin.msg_event",
            "feishu_admin.msg_account_sync_state",
            "feishu_admin.msg_account_event",
            "feishu_admin.msg_account_conversation"
          ],
          "write": [
            "feishu_admin.msg_account_sync_state",
            "feishu_admin.msg_account_event",
            "feishu_admin.msg_account_conversation"
          ],
          "functions": []
        }
      }
    }
  }
}

/** Ordinary authenticated Messenger only. Host special-service selection must
 * remain before this augmentation; this module never creates a principal. */
export function augmentMessengerM1Capabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  if (!context || !['http', 'internal', 'websocket'].includes(context.entrypoint)
    || (context.entrypoint === 'websocket' && context.principal?.credentialKind !== 'realtime') || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff || context.databaseScope?.operator || context.service || context.job || context.operator || context.staff || context.protocol || context.databaseScope?.authFlow
      || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  if (module === 'organization' || module === 'auth') return { ...base, errors: { ...base.errors, CONTACT_UNAVAILABLE: { statusCode: 404, message: '联系人或资源不可用。' } } }
  if (module !== 'messenger') return base
  const union = <T>(a: readonly T[] = [], b: readonly T[] = []): T[] => [...new Set([...a, ...b])]
  const datasources = { ...base.datasources }
  for (const [name, value] of Object.entries(extension.datasources)) {
    const old = datasources[name]
    datasources[name] = { ...old, ...value, read: union(old?.read, value.read), write: union(old?.write, value.write),
      functions: union(old?.functions, value.functions), writeFunctions: union(old?.writeFunctions, value.writeFunctions) }
  }
  return { ...base, blocks: union(base.blocks, extension.blocks), modules: union(base.modules, extension.modules),
    errors: { ...base.errors, ...extension.errors }, datasources,
    readScopes: { ...base.readScopes, ...extension.readScopes }, writeScopes: { ...base.writeScopes, ...extension.writeScopes } }
}
