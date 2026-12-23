import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'

export interface ContactsAdapter {
  kind: 'helpdesk' | 'call' | 'okr' | 'message' | 'group'
  key: string
  path: string
}

/** Public application-route registrations, never credentials or a caller URL. */
export function larkContactsAdapters(raw = process.env.LARK_CONTACTS_ADAPTERS_JSON): ContactsAdapter[] {
  if (raw === undefined || raw === '') return []
  try {
    if (Buffer.byteLength(raw, 'utf8') > 65536) throw new Error()
    const records: unknown = JSON.parse(raw)
    if (!Array.isArray(records) || records.length > 100) throw new Error()
    const keys = new Set<string>()
    return records.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'key,kind,path') throw new Error()
      const row = value as ContactsAdapter
      if (!['helpdesk','call','okr','message','group'].includes(row.kind) || typeof row.key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(row.key)
        || (row.kind !== 'helpdesk' && row.key !== 'default') || typeof row.path !== 'string' || row.path.length > 2048
        || !/^\/(?!\/)/.test(row.path) || /[\\\u0000-\u0020\u007f]/.test(row.path)) throw new Error()
      const url = new URL(row.path, 'https://contacts.invalid')
      if (url.origin !== 'https://contacts.invalid' || url.username || url.password || url.hash || url.href.slice(url.origin.length) !== row.path) throw new Error()
      // Prevent encoded separators/control characters from changing navigation
      // semantics after a client decodes a path. Queries remain registered data.
      if (/%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(url.pathname)) throw new Error()
      const key = row.kind + ':' + row.key
      if (keys.has(key)) throw new Error()
      keys.add(key)
      return { kind: row.kind, key: row.key, path: row.path }
    })
  } catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', '通讯录适配器须登记唯一类型、业务键与应用内相对路径。', 503) }
}
