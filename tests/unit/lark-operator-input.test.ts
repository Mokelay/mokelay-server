import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import { readOperatorInput } from '../../server/utils/lark/operator'
it('reads one bounded private JSON envelope from split UTF-8 chunks', async () => {
 const input = { command: 'platform.jobs.retry', params: { reason: '供应商恢复' } }, bytes = Buffer.from(JSON.stringify(input))
 expect(await readOperatorInput(Readable.from([bytes.subarray(0,57), bytes.subarray(57)]))).toEqual(input)
})
it('refuses oversized or malformed private input before connecting to a database', async () => {
 await expect(readOperatorInput(Readable.from([Buffer.alloc(16385,32)]))).rejects.toThrow('too large')
 await expect(readOperatorInput(Readable.from(['{}{}']))).rejects.toThrow()
})
