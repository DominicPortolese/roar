class RoarRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.remaining = options.processorOptions.maxFrames
    this.buffer = new Float32Array(2048)
    this.used = 0
    this.stopped = false
    this.port.onmessage = event => { if (event.data === 'stop') this.finish() }
  }

  flush() {
    if (!this.used) return
    const chunk = this.buffer.slice(0, this.used)
    this.port.postMessage(chunk, [chunk.buffer])
    this.used = 0
  }

  finish() {
    if (this.stopped) return
    this.stopped = true
    this.flush()
    this.port.postMessage('done')
  }

  process(inputs) {
    if (this.stopped) return false
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (let index = 0; index < channel.length && this.remaining > 0; index++) {
      this.buffer[this.used++] = channel[index]
      this.remaining--
      if (this.used === this.buffer.length) this.flush()
    }
    if (this.remaining === 0) this.finish()
    return !this.stopped
  }
}

registerProcessor('roar-recorder', RoarRecorder)