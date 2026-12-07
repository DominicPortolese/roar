import { ArrowRight, Check, Headphones, Mic, Pause, Play, Square } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { quietGameSounds } from './gameSound'
import { message } from './roomApi'
import type { ReferenceAsset } from './roomApi'
import { useRecording } from './useRecording'

const bars = [18, 33, 49, 29, 63, 91, 54, 114, 76, 140, 101, 65, 123, 82, 153, 111, 62, 93, 52, 73, 40, 25, 34, 15]

export function Capture({ reference, clipSeconds, pending = false, submitted = false, expired = false,
  replayWindowSeconds, load, onError, onSave, saveLabel = 'Submit and share' }: {
  reference: ReferenceAsset | null; clipSeconds: number; pending?: boolean; submitted?: boolean; expired?: boolean
  replayWindowSeconds?: number; load: (signal: AbortSignal) => Promise<Blob>; onError: (error: string) => void
  onSave: (clip: Blob) => Promise<boolean>; saveLabel?: string
}) {
  const audio = useRef<HTMLAudioElement>(null)
  const preview = useRef<HTMLAudioElement>(null)
  const [ready, setReady] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [mic, setMic] = useState('')
  const [checking, setChecking] = useState(false)
  const recording = useRecording(clipSeconds)
  const [previewUrl, setPreviewUrl] = useState('')
  const busy = recording.phase !== 'idle'
  const clip = recording.clip
  const fetchReference = useEffectEvent(load)
  const reportError = useEffectEvent(onError)

  useEffect(() => {
    if (!clip) return
    const url = URL.createObjectURL(clip)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [clip])

  useEffect(() => {
    const controller = new AbortController()
    const element = audio.current
    if (!element) return
    let url: string | undefined
    void fetchReference(controller.signal).then(blob => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      element.src = url
      setReady(true)
    }).catch(error => { if (!controller.signal.aborted) reportError(message(error)) })
    return () => {
      controller.abort()
      element.pause()
      element.removeAttribute('src')
      element.load()
      if (url) URL.revokeObjectURL(url)
    }
  }, [])

  async function checkMic() {
    audio.current?.pause()
    if (!navigator.mediaDevices?.getUserMedia) {
      setMic('Microphone access requires localhost or HTTPS.')
      return
    }
    setChecking(true)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach(track => track.stop())
      setMic('Microphone ready. Nothing was recorded.')
    } catch (error) {
      setMic(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Microphone access denied. You can still submit a fixture.'
        : 'Microphone unavailable. You can still submit a fixture.')
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="reference" data-mic-busy={busy || checking}>
      <audio ref={audio} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
      <div className="sound-stage" data-playing={playing} aria-hidden="true">
        <span className="stage-label">{reference?.label.toUpperCase() ?? 'SYNTHETIC REFERENCE'}</span>
        <div className="waveform">{bars.map((height, index) => <span key={index} style={{ height, animationDelay: `${index * 27}ms` }} />)}</div>
        <Headphones size={18} className="stage-icon" />
      </div>
      <div className="sound-controls">
        <button className={reference ? 'secondary' : 'primary'} disabled={!ready || checking || busy} onClick={() => {
          preview.current?.pause()
          if (playing) audio.current?.pause()
          else void audio.current?.play().catch(() => onError('Could not play the reference. Try again.'))
        }}>{playing ? <Pause size={18} /> : <Play size={18} />}{playing ? 'Pause reference' : 'Play reference'}</button>
        {!reference && <button className="secondary" onClick={() => void checkMic()} disabled={checking} aria-describedby="mic-disclosure"><Mic size={18} />{checking ? 'Checking...' : 'Check microphone'}</button>}
        {reference && <span className="muted"><a href={reference.source}>{reference.label}</a> by {reference.credit} (<a href={reference.licenseUrl}>{reference.license}</a>), edited</span>}
      </div>
      {!reference && <p id="mic-disclosure" className="muted">This check requests access without recording or uploading audio.</p>}
      {mic && <p role="status" className="muted">{mic}</p>}
      {reference && <div className="capture">
        {submitted ? <p role="status" className="notice"><Check size={18} /> Attempt submitted</p> : <>
          <p id="share-disclosure" className="muted">{replayWindowSeconds === undefined
            ? 'Solo recordings are sent for scoring after you save all your attempts. They are not shared with a room.'
            : `Use headphones if you can. Submitting shares your clip with everyone in this room for voting. Room replays expire ${replayWindowSeconds} seconds after results, or sooner when the host advances or closes the room. Room members can save a video locally.`}</p>
          {recording.problem && <p role="alert" className="notice error">{recording.problem}</p>}
          {busy && <p role="status" className="muted">{recording.phase === 'permission' ? 'Waiting for microphone permission...' : recording.phase === 'recording' ? `Recording (up to ${clipSeconds} seconds)` : 'Preparing recording...'}</p>}
          {clip && <audio controls aria-label="Preview your recording" ref={preview} src={previewUrl || undefined}
            onPlay={() => audio.current?.pause()} />}
          <div className="sound-controls">
            {recording.phase === 'recording' && <button className="primary" onClick={recording.stop}><Square size={16} />Stop recording</button>}
            {busy ? <button className="secondary" onClick={recording.discard}>Discard</button> : <button
              className={clip ? 'secondary' : 'primary'} disabled={pending || expired}
              data-silent-click aria-describedby="share-disclosure" onClick={() => { audio.current?.pause(); preview.current?.pause(); quietGameSounds(); void recording.start() }}>
              <Mic size={18} />{clip ? 'Record again' : 'Record attempt'}
            </button>}
            {clip && !busy && <>
              <button className="text-button" disabled={pending} onClick={recording.discard}>Discard</button>
              <button className="primary" disabled={pending || expired} aria-describedby="share-disclosure" onClick={() => {
                preview.current?.pause()
                void onSave(clip).then(accepted => { if (accepted) recording.discard() })
              }}>{pending ? 'Uploading...' : saveLabel}<ArrowRight size={18} /></button>
            </>}
          </div>
        </>}
      </div>}
    </div>
  )
}