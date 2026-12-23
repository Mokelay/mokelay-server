import mysql, { type PoolConnection, type Pool, type RowDataPacket, type ResultSetHeader } from 'mysql2/promise'
import type postgres from 'postgres'

/** Test-fixture compatibility only. Never imported by production/Worker code.
 * Preserves existing API assertions while executing fixture writes and reads on
 * actual MySQL. Unsupported PostgreSQL syntax fails instead of simulating data.
 */
export function mysqlFixtureSql(pool: Pool, schema = 'lark'): postgres.Sql {
  const functions = new Map<string, string>()
  const quote = (name: string) => {
    if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error('Invalid fixture identifier')
    return '`' + name + '`'
  }
  function statements(source: string) {
    const result: string[] = []; let start = 0, mode = ''
    for (let i = 0; i < source.length; i++) {
      if (mode === '$$') { if (source.slice(i,i+2) === '$$') { mode='';i++ }; continue }
      if (mode) {
        if (source[i] === mode) { if (source[i+1] === mode) i++; else mode='' }
        continue
      }
      if (source.slice(i,i+2) === '$$') { mode='$$';i++ }
      else if (['\'', '"'].includes(source[i]!)) mode=source[i]!
      else if (source[i] === ';') { if (source.slice(start,i).trim()) result.push(source.slice(start,i).trim()); start=i+1 }
    }
    if (source.slice(start).trim()) result.push(source.slice(start).trim())
    return result
  }
  function translate(source: string) {
    let text = source.replace(/\bfeishu_admin\./g, quote(schema) + '.')
    text = text.replace(/\bgen_random_uuid\(\)/gi, 'UUID()')
    text = text.replace(/FROM generate_series\((\d+),(\d+)\)(?:\s*(\w+))?/gi, (_, start, end, alias) => {
      const low = Number(start), high = Number(end)
      if (low > high || high - low > 1000) throw new Error('Fixture series exceeds its budget')
      return 'FROM (' + Array.from({ length: high - low + 1 }, (__, i) => 'SELECT ' + (low + i) + '+0e0 AS n').join(' UNION ALL ') + ') AS ' + (alias ?? 'fixture_series')
    })
    text = text.replace(/extract\(epoch\s+from\s*\((\w+)-(\w+)\)\)/gi, 'TIMESTAMPDIFF(MICROSECOND,$2,$1)/1000000e0')
    text = text.replace(/\binterval\s+'(-?\d+)\s+(microsecond|millisecond|second|minute|hour|day|week|month|year)s?'/gi, (_, n, unit) => unit.toLowerCase() === 'millisecond' ? 'INTERVAL ' + (Number(n) * 1000) + ' MICROSECOND' : 'INTERVAL ' + n + ' ' + unit.toUpperCase())
    text = text.replace(/(\?|\d+)\s*\*\s*INTERVAL\s+(\d+)\s+(SECOND|MINUTE|HOUR|DAY)\b/gi, 'INTERVAL ($1*$2) $3')
    text = text.replace(/\b(?:clock_timestamp|statement_timestamp|now)\(\)/gi, 'CURRENT_TIMESTAMP(6)')
    text = text.replace(/date_trunc\('hour',\s*CURRENT_TIMESTAMP\(6\)\)/gi, "CAST(DATE_FORMAT(CURRENT_TIMESTAMP(6),'%Y-%m-%d %H:00:00') AS DATETIME(6))")
    text = text.replace(/count\((\*|[\w.]+)\)::(?:int|integer)\b/gi, '(COUNT($1)+0e0)')
    text = text.replace(/bool_and\(([\w.]+ IS (?:NOT )?NULL)\)/gi, 'MIN(CASE WHEN $1 THEN 1 ELSE 0 END)')
    text = text.replace(/to_char\(([\w.]+),'US'\)/gi, "DATE_FORMAT($1,'%f')")
    text = text.replace(/([\w.]+)::text\s*\|\|\s*('(?:''|[^'])*')/g, 'CONCAT($1,$2)')
    text = text.replace(/('(?:''|[^'])*'|\?|UUID\(\)|[A-Za-z_][\w.]*)(?:::)(text|uuid|bigint|int|integer|jsonb|timestamptz)\b/gi,
      (_, value, type) => type === 'jsonb' ? 'CAST(' + value + ' AS JSON)' : ['text','uuid'].includes(type) ? '(CAST(' + value + ' AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_as_cs)' : ['int','integer'].includes(type) ? '(' + value + '+0e0)' : value)
    text = text.replace(/([\w.]+)\s*->>\s*'([\w]+)'/g, "JSON_UNQUOTE(JSON_EXTRACT($1,'$.$2'))")
    text = text.replace(/\bOVERRIDING SYSTEM VALUE\s*/gi, '')
    text = text.replace(/\bFOR UPDATE(?: OF \w+)? SKIP LOCKED LIMIT (\d+)/gi, 'LIMIT $1 FOR UPDATE SKIP LOCKED')
    text = text.replace(/'(?:(?:'')|[^'])*'|\b(sensitive)\b/g, (token, reserved) => reserved ? quote(reserved) : token)
    if (/::|\bpg_\w+|\bLANGUAGE\s+plpgsql\b/i.test(text)) throw new Error('Unsupported MySQL fixture syntax: ' + text.slice(0, 180))
    return text
  }
  const values = (input: unknown[]) => input.map(value => value instanceof Date || Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : value !== null && typeof value === 'object' ? JSON.stringify(value) : value)

  function bind(connection?: PoolConnection): postgres.Sql {
    const run = async (source: string, params: unknown[] = []): Promise<any> => {
      const parts = statements(source)
      if (parts.length > 1) { let result; for (const part of parts) result = await run(part, params); return result }
      source = parts[0] ?? ''
      if (!source) return []
      let own: PoolConnection | undefined
      const client = connection ?? (own = await pool.getConnection())
      try {
        const lockTimeout = /^SET LOCAL lock_timeout='(\d+)ms'$/i.exec(source)
        if (lockTimeout) {
          if (!connection) throw new Error('Local fixture lock timeout requires a transaction')
          await client.query('SET SESSION innodb_lock_wait_timeout=?', [Math.max(1, Math.ceil(Number(lockTimeout[1]) / 1000))])
          return []
        }
        const defined = /^CREATE (?:OR REPLACE )?FUNCTION ([\w.]+)\(\) RETURNS trigger LANGUAGE plpgsql AS \$\$\s*BEGIN\s*(.*?)\s*END\s*\$\$$/is.exec(source)
        if (defined) { functions.set(defined[1]!, defined[2]!); return [] }
        const trigger = /^CREATE TRIGGER (\w+) (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON ([\w.]+) FOR EACH ROW EXECUTE FUNCTION ([\w.]+)\(\)$/i.exec(source)
        if (trigger) {
          let body = functions.get(trigger[5]!)
          if (body === undefined) throw new Error('Unregistered fixture trigger function')
          body = body.replace(/RETURN (NEW|OLD);?/gi, '').replace(/RAISE EXCEPTION ('(?:''|[^'])*')/gi, "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT=$1")
          body = body.replace(/PERFORM pg_sleep\((\d+)\)/gi, 'DO SLEEP($1)')
          await client.query(translate(`CREATE TRIGGER ${schema}.${trigger[1]} ${trigger[2]} ${trigger[3]} ON ${trigger[4]} FOR EACH ROW BEGIN ${body} END`))
          return []
        }
        if (/^DROP FUNCTION/i.test(source)) { functions.delete(source.replace(/^DROP FUNCTION\s+(?:IF EXISTS\s+)?/i,'').replace(/\(\)$/,'')); return [] }
        if (/^DROP TRIGGER/i.test(source)) { await client.query(source.replace(/ ON [\w.]+$/i,'').replace(/^DROP TRIGGER (\w+)$/i, 'DROP TRIGGER `' + schema + '`.$1')); return [] }
        if (/^TRUNCATE\b/i.test(source)) {
          // This adapter is created only for a private disposable test instance.
          const tableNames = source.replace(/^TRUNCATE\s+(?:TABLE\s+)?/i,'').replace(/(?:RESTART IDENTITY|CASCADE)/gi,'').split(',').map(t=>t.trim().split('.').at(-1)!.replaceAll('"',''))
          const [edges] = await client.query<RowDataPacket[]>('SELECT TABLE_NAME AS child,REFERENCED_TABLE_NAME AS parent FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=? AND REFERENCED_TABLE_NAME IS NOT NULL', [schema])
          const all = new Set(tableNames)
          if (/CASCADE/i.test(source)) { let changed = true; while(changed) { changed=false; for(const e of edges) if(all.has(e.parent)&&!all.has(e.child)){all.add(e.child);changed=true} } }
          // The default metadata cache can still report an earlier ID after a
          // prior fixture reset. Read current InnoDB allocation, not cached stats.
          await client.query('SET SESSION information_schema_stats_expiry=0')
          const [sequences] = await client.query<RowDataPacket[]>('SELECT TABLE_NAME,AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN (' + [...all].map(() => '?').join(',') + ') AND AUTO_INCREMENT IS NOT NULL', [schema,...all])
          const nextIds = new Map(sequences.map(row => [row.TABLE_NAME, String(row.AUTO_INCREMENT)]))
          await client.query('SET FOREIGN_KEY_CHECKS=0')
          try { for(const name of all) {
            // Most of the full ownership graph is empty in an Auth scenario.
            // Avoid hundreds of unnecessary DDL statements, while checking
            // actual rows instead of approximate information_schema row counts.
            if (!/RESTART IDENTITY/i.test(source)) {
              const [present] = await client.query<RowDataPacket[]>('SELECT 1 FROM ' + quote(schema) + '.' + quote(name) + ' LIMIT 1')
              if (!present.length) continue
            }
            await client.query('TRUNCATE TABLE ' + quote(schema) + '.' + quote(name))
            // PostgreSQL TRUNCATE defaults to CONTINUE IDENTITY. Reusing IDs
            // would incorrectly reuse independent account-scoped rate buckets.
            const next = nextIds.get(name)
            if (!/RESTART IDENTITY/i.test(source) && next) {
              if (!/^[1-9]\d*$/.test(next)) throw new Error('Invalid fixture sequence')
              await client.query('ALTER TABLE ' + quote(schema) + '.' + quote(name) + ' AUTO_INCREMENT=' + next)
            }
          } }
          finally { await client.query('SET FOREIGN_KEY_CHECKS=1') }
          if(all.has('cal_booking')) await client.query('DELETE FROM ' + quote(schema) + '._mokelay_cal_booking_exclusion')
          if(all.has('tenant') && /RESTART IDENTITY/i.test(source)) await client.query('UPDATE ' + quote(schema) + '._mokelay_tenant_identity SET sequence_value=0 WHERE singleton=1')
          return []
        }
        // PostgreSQL interval fixture values remain bound parameters; reject
        // unsupported units rather than interpolating SQL supplied by a value.
        let parameterIndex = 0
        const fixtureParams = [...params]
        source = source.replace(/'(?:''|[^'])*'|\?(::interval|(?:::text)?::timestamptz)?/gi, (token, cast) => {
          if (token.startsWith("'")) return token
          const index = parameterIndex++
          if (!cast) return token
          if (cast.toLowerCase().endsWith('::timestamptz')) {
            const value = fixtureParams[index]
            if (value === null) return '?'
            if (value instanceof Date) { fixtureParams[index] = value.toISOString().replace('T', ' ').replace(/Z$/, ''); return '?' }
            // Explicit timestamp fixture casts retain microseconds. Strings in
            // text/JSON columns are deliberately left untouched.
            if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(String(value))) throw new Error('Fixture timestamp must be explicit UTC')
            fixtureParams[index] = String(value).replace('T', ' ').replace(/Z$/, '')
            return '?'
          }
          const parsed = /^(-?\d+(?:\.\d+)?)\s+(microsecond|millisecond|second|minute|hour|day|week)s?$/i.exec(String(fixtureParams[index]))
          if (!parsed) throw new Error('Unsupported bound fixture interval')
          const scale: Record<string, number> = { microsecond: 1, millisecond: 1000, second: 1000000, minute: 60000000, hour: 3600000000, day: 86400000000, week: 604800000000 }
          const micros = Number(parsed[1]) * scale[parsed[2]!.toLowerCase()]!
          if (!Number.isSafeInteger(micros)) throw new Error('Fixture interval exceeds exact microsecond range')
          fixtureParams[index] = micros
          return 'INTERVAL ? MICROSECOND'
        })
        const returning = /\s+RETURNING\s+(.+)$/is.exec(source)
        const projection = returning?.[1]
        let query = translate(returning ? source.slice(0, returning.index) : source)
        let args = values(fixtureParams)
        if (/\$\d+/.test(query)) { const ordered: unknown[]=[]; query=query.replace(/\$(\d+)/g,(_,i)=>{ordered.push(args[Number(i)-1]);return '?'});args=ordered }
        const noConflict = /\s+ON CONFLICT(?:\s*\([^)]*\))? DO NOTHING$/i.test(query)
        if (noConflict) query=query.replace(/\s+ON CONFLICT(?:\s*\([^)]*\))? DO NOTHING$/i,'')
        // Fixture-only upserts use the model's declared unique key. Preserve
        // RETURNING id for both insert and update instead of using row counts.
        query = query.replace(/ON CONFLICT\s*\([\w, ]+\)\s+DO UPDATE SET\s+/i, 'ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id),')
        query = query.replace(/\bEXCLUDED\.(\w+)/gi, 'VALUES($1)')
        const target = /^(INSERT INTO|UPDATE|DELETE FROM)\s+((?:`[^`]+`\.)?`?\w+`?)/i.exec(query)
        let ids: unknown[] | undefined, transaction = false
        if (projection && target && target[1]!.toUpperCase() !== 'INSERT INTO') {
          if (!connection) { await client.beginTransaction(); transaction=true }
          const where = /\sWHERE\s(.+)$/is.exec(query)
          const start = where?.index ?? query.length
          const offset = (query.slice(0,start).match(/\?/g) ?? []).length
          const [rows] = await client.query<RowDataPacket[]>('SELECT id FROM ' + target[2] + (where ? ' WHERE ' + where[1] : '') + ' FOR UPDATE', args.slice(offset))
          ids=rows.map(r=>r.id)
        }
        try {
          let result
          try { [result]=await client.query(query,args) }
          catch(error) { if(noConflict && (error as {code?:string}).code==='ER_DUP_ENTRY') return []; throw error }
          let rows: unknown[]
          if(projection && target) {
            if(target[1]!.toUpperCase()==='INSERT INTO') ids=[(result as ResultSetHeader).insertId]
            if(!ids?.length) rows=[]
            else [rows]=await client.query<RowDataPacket[]>('SELECT ' + translate(projection) + ' FROM ' + target[2] + ' WHERE id IN (' + ids.map(()=>'?').join(',') + ')', ids)
          } else rows=Array.isArray(result)? result : []
          // MySQL reports predicate projections as integer columns. Preserve
          // the existing fixture boolean contract without coercing numeric IDs.
          const predicates = [...source.matchAll(/\bIS (?:NOT )?NULL\)? AS (\w+)/gi)].map(match => match[1]!)
          predicates.push(...[...source.matchAll(/\b[\w.]+\s*[<>]=?\s*(?:now|clock_timestamp|statement_timestamp)\(\)\s+AS\s+(\w+)/gi)].map(match => match[1]!))
          for (const row of rows as Record<string, unknown>[]) for (const name of predicates) {
            if (row[name] !== null && row[name] !== undefined) row[name] = Number(row[name]) === 1
          }
          if(transaction) await client.commit()
          Object.defineProperty(rows,'count',{value:Array.isArray(result)?result.length:(result as ResultSetHeader).affectedRows,enumerable:false})
          return rows
        } catch(error) { if(transaction) await client.rollback(); throw error }
      } finally { own?.release() }
    }
    const tagged = ((strings: TemplateStringsArray, ...params: unknown[]) => {
      if (!Array.isArray(strings) || !Object.hasOwn(strings,'raw')) throw new Error('Unsupported fixture SQL interpolation helper')
      return run(strings.reduce((text, part, index) => text + (index ? '?' : '') + part, ''), params)
    }) as unknown as postgres.Sql
    tagged.unsafe = run as never
    tagged.json = ((value: unknown) => JSON.stringify(value)) as never
    tagged.begin = (async (callback: (tx: postgres.TransactionSql) => Promise<unknown>) => {
      const client=await pool.getConnection()
      const [settings] = await client.query<RowDataPacket[]>('SELECT @@innodb_lock_wait_timeout AS value')
      try {await client.beginTransaction();const result=await callback(bind(client) as unknown as postgres.TransactionSql);await client.commit();return result}
      catch(error){await client.rollback();throw error} finally{try{await client.query('SET SESSION innodb_lock_wait_timeout=?',[Number(settings[0]!.value)])}finally{client.release()}}
    }) as never
    tagged.end = (async () => { if(!connection) await pool.end() }) as never
    return tagged
  }
  return bind()
}
