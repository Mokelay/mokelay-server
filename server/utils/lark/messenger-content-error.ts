import type { MokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'

// The DSL validates the entire envelope before entering the message fragment.
// A rejected AST node has the same public error on both transports. Keep outer
// fields, absent content, array limits and invalid frames as validation errors.
export function messengerContentError(
  error: MokelayErrorResponse['error'],
  transport: 'http' | 'ws',
): MokelayErrorResponse['error'] {
  if (error.code !== 'PROCESSOR_VALIDATION_FAILED') return error
  const field = (error.details as {field?:unknown} | undefined)?.field
  const node = transport === 'http'
    ? /^request\/body\/content\/blocks\/\d+(?:\/|$)/
    : /^frame\/payload\/command\/content\/blocks\/\d+(?:\/|$)/
  if (typeof field !== 'string' || !node.test(field)) return error
  return { ...error, code:'CONTENT_INVALID', message:'内容包含不支持的格式，请检查后重试。' }
}
