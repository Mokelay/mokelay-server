/** The only environment-derived values visible to DSL processors. Never add credentials here. */
export function publicRuntimeConfig() {
  return Object.freeze({ MOKELAY_APIS_R2_PREFIX: process.env.MOKELAY_APIS_R2_PREFIX })
}
