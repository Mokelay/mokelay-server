import type { CapabilityPolicy, ReadScopeGrant, WriteScopeGrant } from 'mokelay-server-core/utils/execution-context'

/** Files integration extends only the owning business modules. Actor identity,
 * protocol authentication and Files storage capabilities remain host concerns.
 * Cross-module tables occur exclusively in fixed subject grants; every called
 * fragment must additionally pass its own module's ordinary table policy. */
const extensions: Readonly<Record<string, CapabilityPolicy>> = {
  "tasks": {
    "blocks": [
      "list",
      "aggregate"
    ],
    "modules": [
      "auth",
      "contacts",
      "organization",
      "messenger",
      "files"
    ],
    "errors": {
      "SESSION_REVOKED": {
        "statusCode": 401,
        "message": "会话已失效。"
      },
      "RATE_LIMITED": {
        "statusCode": 429,
        "message": "请求或存储额度受限。"
      },
      "VERSION_CONFLICT": {
        "statusCode": 409,
        "message": "文件、上传意图或扫描版本已改变。"
      },
      "IDEMPOTENCY_CONFLICT": {
        "statusCode": 409,
        "message": "同一请求键对应的内容不同。"
      },
      "SERVICE_FORBIDDEN": {
        "statusCode": 403,
        "message": "服务身份没有获得当前操作权限。"
      },
      "FILE_NOT_READY": {
        "statusCode": 409,
        "message": "文件尚未上传完成、扫描通过或处理完毕。"
      },
      "FILE_UNAVAILABLE": {
        "statusCode": 404,
        "message": "文件或目标不可用。"
      },
      "VALIDATION": {
        "statusCode": 422,
        "message": "文件字段、用途、摘要或目标无效。"
      },
      "FILE_LIMIT_EXCEEDED": {
        "statusCode": 422,
        "message": "超出目标业务的文件限制。"
      },
      "FILE_REJECTED": {
        "statusCode": 422,
        "message": "文件扫描或内容检查失败。"
      },
      "UPLOAD_EXPIRED": {
        "statusCode": 410,
        "message": "上传意图已到期。"
      },
      "RANGE_NOT_SATISFIABLE": {
        "statusCode": 416,
        "message": "不支持该字节范围。"
      },
      "FILE_STORAGE_UNAVAILABLE": {
        "statusCode": 503,
        "message": "私有文件存储暂不可用，请稍后重试。"
      },
      "EXTERNAL_DISABLED": {
        "statusCode": 403,
        "message": "当前外联策略不允许新沟通。"
      },
      "EXTERNAL_RELATION_REQUIRED": {
        "statusCode": 403,
        "message": "需要已建立的外部联系关系。"
      },
      "SPEAK_FORBIDDEN": {
        "statusCode": 403,
        "message": "当前群发言权限不足。"
      }
    },
    "datasources": {
      "Lark": {
        "read": [
          "feishu_admin.task_policy",
          "feishu_admin.task_attachment"
        ],
        "write": [
          "feishu_admin.task_attachment"
        ],
        "functions": [
          "feishu_admin.read_task_file_target"
        ]
      }
    },
    "readScopes": {
      "tasks__files_subject": {
        "fragments": [
          "tasks__files_subject_policy",
          "tasks__files_group_plan"
        ],
        "blocks": [
          "read",
          "list",
          "page",
          "aggregate",
          "treeQuery",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.ct_directory_policy",
              "feishu_admin.ct_visibility_rule",
              "feishu_admin.department",
              "feishu_admin.member_department",
              "feishu_admin.scope_department",
              "feishu_admin.scope_group",
              "feishu_admin.scope_member",
              "feishu_admin.scope_set",
              "feishu_admin.user_group",
              "feishu_admin.user_group_member",
              "feishu_admin.member",
              "feishu_admin.tenant",
              "feishu_admin.task_policy",
              "feishu_admin.cal_policy",
              "feishu_admin.task_item",
              "feishu_admin.task_list",
              "feishu_admin.task_list_item",
              "feishu_admin.task_assignment",
              "feishu_admin.task_grant",
              "feishu_admin.task_policy"
            ],
            "functions": []
          }
        }
      },
      "tasks__files_read_subject": {
        "fragments": [
          "tasks__files_read_subject_policy",
          "tasks__files_read_group_plan"
        ],
        "blocks": [
          "read",
          "list",
          "page",
          "aggregate",
          "treeQuery",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.ct_directory_policy",
              "feishu_admin.ct_visibility_rule",
              "feishu_admin.department",
              "feishu_admin.member_department",
              "feishu_admin.scope_department",
              "feishu_admin.scope_group",
              "feishu_admin.scope_member",
              "feishu_admin.scope_set",
              "feishu_admin.user_group",
              "feishu_admin.user_group_member",
              "feishu_admin.member",
              "feishu_admin.tenant",
              "feishu_admin.task_policy",
              "feishu_admin.cal_policy",
              "feishu_admin.task_item",
              "feishu_admin.task_list",
              "feishu_admin.task_list_item",
              "feishu_admin.task_assignment",
              "feishu_admin.task_grant",
              "feishu_admin.task_policy",
              "feishu_admin.task_follower",
              "feishu_admin.task_attachment"
            ],
            "functions": []
          }
        }
      }
    },
    "writeScopes": {
      "tasks__files_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock",
          "tasks__files_locked"
        ],
        "blocks": [
          "read",
          "list",
          "aggregate",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.task_item",
              "feishu_admin.task_list",
              "feishu_admin.task_list_item",
              "feishu_admin.task_assignment",
              "feishu_admin.task_grant",
              "feishu_admin.task_policy",
              "feishu_admin.tenant"
            ],
            "write": [
              "feishu_admin.task_item",
              "feishu_admin.task_list",
              "feishu_admin.task_list_item",
              "feishu_admin.task_assignment",
              "feishu_admin.task_grant",
              "feishu_admin.task_policy",
              "feishu_admin.tenant"
            ],
            "functions": []
          }
        }
      },
      "tasks__files_read_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock",
          "tasks__files_read_locked",
          "tasks__files_read_binding"
        ],
        "blocks": [
          "read",
          "list",
          "aggregate",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.task_item",
              "feishu_admin.task_list",
              "feishu_admin.task_list_item",
              "feishu_admin.task_assignment",
              "feishu_admin.task_grant",
              "feishu_admin.task_policy",
              "feishu_admin.tenant",
              "feishu_admin.task_follower",
              "feishu_admin.task_attachment",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "write": [
              "feishu_admin.task_item",
              "feishu_admin.task_list",
              "feishu_admin.task_list_item",
              "feishu_admin.task_assignment",
              "feishu_admin.task_grant",
              "feishu_admin.task_policy",
              "feishu_admin.tenant",
              "feishu_admin.task_follower",
              "feishu_admin.task_attachment",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "functions": []
          }
        }
      }
    }
  },
  "calendar": {
    "blocks": [
      "list",
      "aggregate"
    ],
    "modules": [
      "auth",
      "contacts",
      "organization",
      "messenger",
      "files"
    ],
    "errors": {
      "SESSION_REVOKED": {
        "statusCode": 401,
        "message": "会话已失效。"
      },
      "RATE_LIMITED": {
        "statusCode": 429,
        "message": "请求或存储额度受限。"
      },
      "VERSION_CONFLICT": {
        "statusCode": 409,
        "message": "文件、上传意图或扫描版本已改变。"
      },
      "IDEMPOTENCY_CONFLICT": {
        "statusCode": 409,
        "message": "同一请求键对应的内容不同。"
      },
      "SERVICE_FORBIDDEN": {
        "statusCode": 403,
        "message": "服务身份没有获得当前操作权限。"
      },
      "FILE_NOT_READY": {
        "statusCode": 409,
        "message": "文件尚未上传完成、扫描通过或处理完毕。"
      },
      "FILE_UNAVAILABLE": {
        "statusCode": 404,
        "message": "文件或目标不可用。"
      },
      "VALIDATION": {
        "statusCode": 422,
        "message": "文件字段、用途、摘要或目标无效。"
      },
      "FILE_LIMIT_EXCEEDED": {
        "statusCode": 422,
        "message": "超出目标业务的文件限制。"
      },
      "FILE_REJECTED": {
        "statusCode": 422,
        "message": "文件扫描或内容检查失败。"
      },
      "UPLOAD_EXPIRED": {
        "statusCode": 410,
        "message": "上传意图已到期。"
      },
      "RANGE_NOT_SATISFIABLE": {
        "statusCode": 416,
        "message": "不支持该字节范围。"
      },
      "FILE_STORAGE_UNAVAILABLE": {
        "statusCode": 503,
        "message": "私有文件存储暂不可用，请稍后重试。"
      },
      "EXTERNAL_DISABLED": {
        "statusCode": 403,
        "message": "当前外联策略不允许新沟通。"
      },
      "EXTERNAL_RELATION_REQUIRED": {
        "statusCode": 403,
        "message": "需要已建立的外部联系关系。"
      },
      "SPEAK_FORBIDDEN": {
        "statusCode": 403,
        "message": "当前群发言权限不足。"
      }
    },
    "datasources": {
      "Lark": {
        "read": [
          "feishu_admin.cal_policy",
          "feishu_admin.cal_attachment"
        ],
        "write": [
          "feishu_admin.cal_attachment"
        ],
        "functions": []
      }
    },
    "readScopes": {
      "calendar__files_subject": {
        "fragments": [
          "calendar__files_subject_policy"
        ],
        "blocks": [
          "read",
          "list",
          "page",
          "aggregate",
          "treeQuery",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.ct_directory_policy",
              "feishu_admin.ct_visibility_rule",
              "feishu_admin.department",
              "feishu_admin.member_department",
              "feishu_admin.scope_department",
              "feishu_admin.scope_group",
              "feishu_admin.scope_member",
              "feishu_admin.scope_set",
              "feishu_admin.user_group",
              "feishu_admin.user_group_member",
              "feishu_admin.member",
              "feishu_admin.tenant",
              "feishu_admin.task_policy",
              "feishu_admin.cal_policy",
              "feishu_admin.cal_event",
              "feishu_admin.cal_calendar",
              "feishu_admin.cal_grant",
              "feishu_admin.cal_attendee",
              "feishu_admin.cal_policy"
            ],
            "functions": []
          }
        }
      },
      "calendar__files_read_subject": {
        "fragments": [
          "calendar__files_read_subject_policy"
        ],
        "blocks": [
          "read",
          "list",
          "page",
          "aggregate",
          "treeQuery",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.ct_directory_policy",
              "feishu_admin.ct_visibility_rule",
              "feishu_admin.department",
              "feishu_admin.member_department",
              "feishu_admin.scope_department",
              "feishu_admin.scope_group",
              "feishu_admin.scope_member",
              "feishu_admin.scope_set",
              "feishu_admin.user_group",
              "feishu_admin.user_group_member",
              "feishu_admin.member",
              "feishu_admin.tenant",
              "feishu_admin.task_policy",
              "feishu_admin.cal_policy",
              "feishu_admin.cal_event",
              "feishu_admin.cal_calendar",
              "feishu_admin.cal_grant",
              "feishu_admin.cal_attendee",
              "feishu_admin.cal_policy",
              "feishu_admin.cal_attachment"
            ],
            "functions": []
          }
        }
      }
    },
    "writeScopes": {
      "calendar__files_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock",
          "calendar__files_locked"
        ],
        "blocks": [
          "read",
          "list",
          "aggregate",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.cal_event",
              "feishu_admin.cal_calendar",
              "feishu_admin.cal_grant",
              "feishu_admin.cal_attendee",
              "feishu_admin.cal_policy",
              "feishu_admin.tenant"
            ],
            "write": [
              "feishu_admin.cal_event",
              "feishu_admin.cal_calendar",
              "feishu_admin.cal_grant",
              "feishu_admin.cal_attendee",
              "feishu_admin.cal_policy",
              "feishu_admin.tenant"
            ],
            "functions": []
          }
        }
      },
      "calendar__files_read_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock",
          "calendar__files_read_locked",
          "calendar__files_read_binding"
        ],
        "blocks": [
          "read",
          "list",
          "aggregate",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.cal_event",
              "feishu_admin.cal_calendar",
              "feishu_admin.cal_grant",
              "feishu_admin.cal_attendee",
              "feishu_admin.cal_policy",
              "feishu_admin.tenant",
              "feishu_admin.cal_attachment",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "write": [
              "feishu_admin.cal_event",
              "feishu_admin.cal_calendar",
              "feishu_admin.cal_grant",
              "feishu_admin.cal_attendee",
              "feishu_admin.cal_policy",
              "feishu_admin.tenant",
              "feishu_admin.cal_attachment",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "functions": []
          }
        }
      }
    }
  },
  "messenger": {
    "blocks": [
      "list"
    ],
    "modules": [
      "auth",
      "contacts",
      "organization",
      "files"
    ],
    "errors": {
      "SESSION_REVOKED": {
        "statusCode": 401,
        "message": "会话已失效。"
      },
      "RATE_LIMITED": {
        "statusCode": 429,
        "message": "请求或存储额度受限。"
      },
      "VERSION_CONFLICT": {
        "statusCode": 409,
        "message": "文件、上传意图或扫描版本已改变。"
      },
      "IDEMPOTENCY_CONFLICT": {
        "statusCode": 409,
        "message": "同一请求键对应的内容不同。"
      },
      "SERVICE_FORBIDDEN": {
        "statusCode": 403,
        "message": "服务身份没有获得当前操作权限。"
      },
      "FILE_NOT_READY": {
        "statusCode": 409,
        "message": "文件尚未上传完成、扫描通过或处理完毕。"
      },
      "FILE_UNAVAILABLE": {
        "statusCode": 404,
        "message": "文件或目标不可用。"
      },
      "VALIDATION": {
        "statusCode": 422,
        "message": "文件字段、用途、摘要或目标无效。"
      },
      "FILE_LIMIT_EXCEEDED": {
        "statusCode": 422,
        "message": "超出目标业务的文件限制。"
      },
      "FILE_REJECTED": {
        "statusCode": 422,
        "message": "文件扫描或内容检查失败。"
      },
      "UPLOAD_EXPIRED": {
        "statusCode": 410,
        "message": "上传意图已到期。"
      },
      "RANGE_NOT_SATISFIABLE": {
        "statusCode": 416,
        "message": "不支持该字节范围。"
      },
      "FILE_STORAGE_UNAVAILABLE": {
        "statusCode": 503,
        "message": "私有文件存储暂不可用，请稍后重试。"
      },
      "EXTERNAL_DISABLED": {
        "statusCode": 403,
        "message": "当前外联策略不允许新沟通。"
      },
      "EXTERNAL_RELATION_REQUIRED": {
        "statusCode": 403,
        "message": "需要已建立的外部联系关系。"
      },
      "SPEAK_FORBIDDEN": {
        "statusCode": 403,
        "message": "当前群发言权限不足。"
      }
    },
    "datasources": {
      "Lark": {
        "read": [
          "feishu_admin.msg_hidden",
          "feishu_admin.msg_message",
          "feishu_admin.msg_attachment",
          "feishu_admin.msg_upload"
        ],
        "write": [
          "feishu_admin.msg_message",
          "feishu_admin.msg_attachment",
          "feishu_admin.msg_upload"
        ],
        "functions": ["feishu_admin.current_database_time"]
      }
    },
    "readScopes": {
      "messenger__files_subject": {
        "fragments": [
          "organization__files_subject_identity",
          "messenger__files_subject_direct_access",
          "messenger__files_subject_group_access"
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
      "messenger__files_read_subject": {
        "fragments": [
          "messenger__files_read_retention"
        ],
        "blocks": [
          "read"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.msg_policy"
            ],
            "functions": []
          }
        }
      }
    },
    "writeScopes": {
      "messenger__files_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock"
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
            ]
          }
        }
      },
      "messenger__files_group_owner": {
        "fragments": [
          "organization__files_group_tenant_state"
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
      "messenger__files_read_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock",
          "messenger__files_read_binding"
        ],
        "blocks": [
          "read",
          "list",
          "assert",
          "executeFragment"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.tenant",
              "feishu_admin.msg_message",
              "feishu_admin.msg_attachment",
              "feishu_admin.msg_upload",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "write": [
              "feishu_admin.tenant",
              "feishu_admin.msg_message",
              "feishu_admin.msg_attachment",
              "feishu_admin.msg_upload",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "functions": []
          }
        }
      }
    }
  },
  "docs": {
    "blocks": [
      "treeQuery",
      "callDbFunction",
      "currentTime",
      "readCookie"
    ],
    "modules": [
      "auth",
      "organization",
      "messenger",
      "contacts"
    ],
    "errors": {
      "SESSION_REVOKED": {
        "statusCode": 401,
        "message": "会话已失效。"
      },
      "POLICY_UNAVAILABLE": {
        "statusCode": 503,
        "message": "策略不可用。"
      },
      "RATE_LIMITED": {
        "statusCode": 429,
        "message": "请求或存储额度受限。"
      },
      "VERSION_CONFLICT": {
        "statusCode": 409,
        "message": "权限版本发生变化。"
      },
      "IDEMPOTENCY_CONFLICT": {
        "statusCode": 409,
        "message": "同一请求键对应的内容不同。"
      },
      "SERVICE_FORBIDDEN": {
        "statusCode": 403,
        "message": "服务身份没有获得当前操作权限。"
      },
      "FILE_NOT_READY": {
        "statusCode": 409,
        "message": "文件尚未上传完成、扫描通过或处理完毕。"
      },
      "FILE_UNAVAILABLE": {
        "statusCode": 404,
        "message": "目标不可用。"
      },
      "VALIDATION": {
        "statusCode": 422,
        "message": "文件字段、用途、摘要或目标无效。"
      },
      "FILE_LIMIT_EXCEEDED": {
        "statusCode": 422,
        "message": "超出目标业务的文件限制。"
      },
      "FILE_REJECTED": {
        "statusCode": 422,
        "message": "文件扫描或内容检查失败。"
      },
      "UPLOAD_EXPIRED": {
        "statusCode": 410,
        "message": "上传意图已到期。"
      },
      "RANGE_NOT_SATISFIABLE": {
        "statusCode": 416,
        "message": "不支持该字节范围。"
      },
      "FILE_STORAGE_UNAVAILABLE": {
        "statusCode": 503,
        "message": "私有文件存储暂不可用，请稍后重试。"
      },
      "EXTERNAL_DISABLED": {
        "statusCode": 403,
        "message": "当前外联策略不允许新沟通。"
      },
      "EXTERNAL_RELATION_REQUIRED": {
        "statusCode": 403,
        "message": "需要已建立的外部联系关系。"
      },
      "SPEAK_FORBIDDEN": {
        "statusCode": 403,
        "message": "当前群发言权限不足。"
      }
    },
    "datasources": {
      "Lark": {
        "read": [
          "feishu_admin.doc_file_binding",
          "feishu_admin.doc_version",
          "feishu_admin.doc_job"
        ],
        "write": [
          "feishu_admin.doc_file_binding",
          "feishu_admin.doc_version",
          "feishu_admin.doc_job"
        ],
        "functions": [
          "feishu_admin.resolve_doc_resource_route"
        ]
      }
    },
    "readScopes": {
      "docs__files_owner_subject": {
        "fragments": [
          "docs__files_plan",
          "docs__files_active_node",
          "docs__files_cut",
          "docs__files_eligible_node",
          "docs__files_link_rank",
          "docs__files_role_rank"
        ],
        "blocks": [
          "read",
          "page",
          "treeQuery",
          "assert",
          "executeFragment",
          "currentTime"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.doc_resource",
              "feishu_admin.doc_space",
              "feishu_admin.doc_acl",
              "feishu_admin.doc_space_member",
              "feishu_admin.doc_policy",
              "feishu_admin.doc_share_link",
              "feishu_admin.doc_link_session"
            ],
            "functions": []
          }
        }
      }
    },
    "writeScopes": {
      "docs__files_owner_subject": {
        "fragments": [
          "organization__files_subject_tenant_lock",
          "docs__files_snapshot",
          "docs__files_active_node",
          "docs__files_cut",
          "docs__files_eligible_node",
          "docs__files_lock_node",
          "docs__files_read_binding",
          "docs__files_read_binding_candidate",
          "docs__files_read_lifecycle",
          "docs__files_read_export",
          "docs__files_read_select_binding",
          "files__bound_object_read_lock",
          "files__bound_reference_read_probe"
        ],
        "blocks": [
          "read",
          "page",
          "treeQuery",
          "assert",
          "executeFragment",
          "currentTime"
        ],
        "datasources": {
          "Lark": {
            "read": [
              "feishu_admin.doc_resource",
              "feishu_admin.doc_space",
              "feishu_admin.doc_acl",
              "feishu_admin.doc_space_member",
              "feishu_admin.doc_policy",
              "feishu_admin.doc_share_link",
              "feishu_admin.doc_link_session",
              "feishu_admin.tenant",
              "feishu_admin.doc_file_binding",
              "feishu_admin.doc_version",
              "feishu_admin.doc_job",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "write": [
              "feishu_admin.doc_space",
              "feishu_admin.doc_resource",
              "feishu_admin.tenant",
              "feishu_admin.doc_file_binding",
              "feishu_admin.doc_version",
              "feishu_admin.doc_job",
              "feishu_admin.stored_object",
              "feishu_admin.managed_resource",
              "feishu_admin.file_reference"
            ],
            "functions": []
          }
        }
      }
    }
  }
}

const union = (left: readonly string[] = [], right: readonly string[] = []) => [...new Set([...left, ...right])]
function readSources(base: ReadScopeGrant['datasources'], extra: ReadScopeGrant['datasources']): ReadScopeGrant['datasources'] {
 return Object.fromEntries([...new Set([...Object.keys(base),...Object.keys(extra)])].map(name=>{
  const a=base[name],b=extra[name]
  return [name,{...a,...b,read:union(a?.read,b?.read),functions:union(a?.functions,b?.functions)}]
 }))
}
function writeSources(base: CapabilityPolicy['datasources'], extra: CapabilityPolicy['datasources']): CapabilityPolicy['datasources'] {
 return Object.fromEntries([...new Set([...Object.keys(base),...Object.keys(extra)])].map(name=>{
  const a=base[name],b=extra[name]
  return [name,{...a,...b,read:union(a?.read,b?.read),write:union(a?.write,b?.write),functions:union(a?.functions,b?.functions),writeFunctions:union(a?.writeFunctions,b?.writeFunctions)}]
 }))
}
function readGrants(base: CapabilityPolicy['readScopes'] = {}, extra: CapabilityPolicy['readScopes'] = {}): CapabilityPolicy['readScopes'] {
 const merged: Record<string,ReadScopeGrant>={...base}
 for(const [key,b] of Object.entries(extra)){
  const a=base[key]
  merged[key]={...a,...b,fragments:union(a?.fragments,b.fragments),blocks:union(a?.blocks,b.blocks),datasources:readSources(a?.datasources??{},b.datasources)}
 }
 return merged
}
function writeGrants(base: CapabilityPolicy['writeScopes'] = {}, extra: CapabilityPolicy['writeScopes'] = {}): CapabilityPolicy['writeScopes'] {
 const merged: Record<string,WriteScopeGrant>={...base}
 for(const [key,b] of Object.entries(extra)){
  const a=base[key]
  merged[key]={...a,...b,fragments:union(a?.fragments,b.fragments),blocks:union(a?.blocks,b.blocks),datasources:writeSources(a?.datasources??{},b.datasources)}
 }
 return merged
}
export function augmentFilesDomainCapabilities(module:string, base:CapabilityPolicy):CapabilityPolicy {
 const extra=extensions[module]
 if(!extra)return base
 return {...base,errors:{...base.errors,...extra.errors},blocks:union(base.blocks,extra.blocks),modules:union(base.modules,extra.modules),
  datasources:writeSources(base.datasources,extra.datasources),readScopes:readGrants(base.readScopes,extra.readScopes),writeScopes:writeGrants(base.writeScopes,extra.writeScopes)}
}
