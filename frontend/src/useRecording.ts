import { useEffect, useRef, useState } from 'react'
import recorderUrl from './recorder-worklet.js?url&no-inline'

type Phase = 'idle' | 'permission' | 'recording' | 'encoding'
type Capture = {
  context: AudioContext
  stream?: MediaStream
  node?: AudioWorkletNode
  source?: MediaStreamAudioSourceNode
  timer?: number
  finalizing: boolean
}

const sampleRate = 16000

async function toWave(samples: Float32Array, inputRate: number): Promise<Blob> {
  const frames = Math.floor(samples.length * sampleRate / inputRate)
  if (frames < sampleRate / 4) throw new Error('Record at least a quarter of a second.')
  const offline = new OfflineAudioContext(1, frames, sampleRate)
  const input = offline.createBuffer(1, samples.length, inputRate)
  input.getChannelData(0).set(samples)
  const source = offline.createBufferSource()
  source.buffer = input
  source.connect(offline.destination)
  source.start()
  const mono = (await offline.startRendering()).getChannelData(0)
  const output = new DataView(new ArrayBuffer(44 + mono.length * 2))
  function tag(offset: number, label: string) {
    for (let index = 0; index < label.length; index++) output.setUint8(offset + index, label.charCodeAt(index))
  }
  tag(0, 'RIFF')
  output.setUint32(4, output.byteLength - 8, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  output.setUint32(16, 16, true)
  output.setUint16(20, 1, true)
  output.setUint16(22, 1, true)
  output.setUint32(24, sampleRate, true)
  output.setUint32(28, sampleRate * 2, true)
  output.setUint16(32, 2, true)
  output.setUint16(34, 16, true)
  tag(36, 'data')
  output.setUint32(40, mono.length * 2, true)
  mono.forEach((value, index) => output.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true))
  return new Blob([output.buffer], { type: 'audio/wav' })
}

function release(capture: Capture) {
  window.clearTimeout(capture.timer)
  capture.stream?.getTracks().forEach(track => track.stop())
  if (capture.node) {
    capture.node.port.onmessage = null
    capture.node.port.close()
    capture.node.onprocessorerror = null
    capture.node.disconnect()
  }
  capture.source?.disconnect()
  if (capture.context.state !== 'closed') void capture.context.close().catch(() => undefined)
}

export function useRecording(maxSeconds: number) {
  const active = useRef<Capture | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [clip, setClip] = useState<Blob | null>(null)
  const [problem, setProblem] = useState('')

  useEffect(() => () => {
    if (active.current) release(active.current)
    active.current = null
  }, [])

  function stop() {
    const capture = active.current
    if (!capture?.node || capture.finalizing) return
    capture.finalizing = true
    setPhase('encoding')
    capture.node.port.postMessage('stop')
    window.clearTimeout(capture.timer)
    capture.timer = window.setTimeout(() => {
      if (active.current !== capture) return
      active.current = null
      release(capture)
      setPhase('idle')
      setProblem('The recording stopped unexpectedly. Try again.')
    }, 1200)
  }

  function discard() {
    const capture = active.current
    active.current = null
    if (capture) release(capture)
    setClip(null)
    setPhase('idle')
    setProblem('')
  }

  async function start() {
    if (active.current) return
    setProblem('')
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      setProblem('Recording needs a browser with Web Audio support on localhost or HTTPS.')
      return
    }
    setClip(null)
    let capture: Capture | undefined
    try {
      const context = new AudioContext()
      capture = { context, finalizing: false }
      const recording = capture
      active.current = recording
      setPhase('permission')
      const resume = context.resume().catch(() => undefined)
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: false },
      })
      if (active.current !== recording) { stream.getTracks().forEach(track => track.stop()); return }
      recording.stream = stream
      await context.audioWorklet.addModule(recorderUrl)
      await resume
      if (active.current !== recording) return
      const limit = Math.floor(context.sampleRate * maxSeconds)
      const samples = new Float32Array(limit)
      let offset = 0
      const node = new AudioWorkletNode(context, 'roar-recorder', {
        channelCount: 1, channelCountMode: 'explicit', processorOptions: { maxFrames: limit },
      })
      recording.node = node
      recording.source = context.createMediaStreamSource(stream)
      node.port.onmessage = event => {
        if (active.current !== recording) return
        if (event.data === 'done') {
          release(recording)
          setPhase('encoding')
          void toWave(samples.subarray(0, offset), context.sampleRate).then(wave => {
            if (active.current === recording) setClip(wave)
          }).catch(error => {
            if (active.current === recording) setProblem(error instanceof Error ? error.message : 'Could not prepare the recording.')
          }).finally(() => {
            if (active.current !== recording) return
            active.current = null
            setPhase('idle')
          })
        } else if (event.data instanceof Float32Array && offset + event.data.length <= limit) {
          samples.set(event.data, offset)
          offset += event.data.length
        }
      }
      node.onprocessorerror = () => {
        if (active.current !== recording) return
        discard()
        setProblem('The recording process stopped. Try again.')
      }
      recording.source.connect(node)
      node.connect(context.destination)
      recording.timer = window.setTimeout(stop, maxSeconds * 1000 + 200)
      setPhase('recording')
    } catch (error) {
      if (capture && active.current !== capture) return
      discard()
      setProblem(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Microphone access denied. Allow access in your browser to record.'
        : 'Microphone unavailable. Check that a device is connected and try again.')
    }
  }

  return { phase, clip, problem, start, stop, discard }
}