export class RuntimeReadiness {
  private phase: 'starting' | 'ready' | 'failed' | 'stopping' = 'starting'
  get state() { return this.phase }
  get ready() { return this.phase === 'ready' }
  complete() { if (this.phase === 'starting') this.phase = 'ready' }
  fail() { if (this.phase !== 'stopping') this.phase = 'failed' }
  stop() { this.phase = 'stopping' }
}

export const larkReadiness = new RuntimeReadiness()
