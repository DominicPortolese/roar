import { Headphones, Mic, MicOff, PhoneOff, Volume2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { message } from './roomApi'
import { VoiceChat } from './voiceChat'
import type { VoicePeer } from './voiceChat'

export function ShowcaseVoice({ code, round, player, token }: { code: string; round: number; player: string; token: string }) {
  const chat = useRef<VoiceChat | null>(null)
  const audio = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'idle' | 'joining' | 'joined'>('idle')
  const [muted, setMuted] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [peers, setPeers] = useState<VoicePeer[]>([])
  const [problem, setProblem] = useState('')

  function leave() {
    chat.current?.close()
    chat.current = null
    setPeers([])
    setMuted(false)
    setBlocked(false)
    setState('idle')
  }

  useEffect(() => {
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      chat.current?.close()
      chat.current = null
    }
  }, [])

  async function join() {
    if (chat.current) return
    setProblem('')
    if (!globalThis.crypto?.randomUUID) { setProblem('Voice chat requires HTTPS or localhost.'); return }
    const current = new VoiceChat({ path: `/${code}/voice/${round}`, player, token, onPeers: setPeers, onProblem: error => {
      if (chat.current === current) { leave(); setProblem(error) }
    } })
    chat.current = current
    setState('joining')
    try {
      await current.start()
      if (chat.current === current) setState('joined')
    } catch (error) {
      if (chat.current !== current) return
      leave()
      setProblem(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Microphone access was denied. Allow it to join voice.' : message(error))
    }
  }

  const connected = peers.filter(peer => peer.connected).length

  return <section className="showcase-voice" aria-label="Round voice chat">
    <div className="voice-controls">
      <span className="voice-label"><Headphones size={18} aria-hidden="true" /> Voice chat</span>
      {state === 'idle' && <button className="secondary" onClick={() => void join()}><Mic size={17} /> Join voice</button>}
      {state === 'joining' && <><span role="status" className="muted">Opening microphone...</span><button className="text-button" onClick={leave}>Cancel</button></>}
      {state === 'joined' && <>
        <button className="icon-button" aria-label={muted ? 'Unmute microphone' : 'Mute microphone'} title={muted ? 'Unmute microphone' : 'Mute microphone'} onClick={() => {
          chat.current?.mute(!muted)
          setMuted(!muted)
        }}>{muted ? <MicOff size={18} /> : <Mic size={18} />}</button>
        <button className="icon-button" aria-label="Leave voice" title="Leave voice" onClick={leave}><PhoneOff size={18} /></button>
      </>}
    </div>
    {state === 'joined' && <p className="muted voice-status" role="status">{muted ? 'Mic muted' : 'Mic live'} / {connected ? `${connected} connected` : peers.length ? 'Connecting...' : 'Waiting for others'}</p>}
    {peers.some(peer => peer.failed) && <p className="muted">Could not reach everyone. Leave voice and rejoin to retry.</p>}
    {blocked && <button className="text-button" onClick={() => {
      void Promise.allSettled(Array.from(audio.current?.querySelectorAll('audio') ?? [], element => element.play()))
        .then(results => setBlocked(results.some(result => result.status === 'rejected')))
    }}><Volume2 size={17} /> Enable voice audio</button>}
    {problem && <p role="alert" className="muted">{problem}</p>}
    <div ref={audio}>{peers.map(peer => peer.stream && <audio key={peer.id} autoPlay ref={element => {
      if (!element || element.srcObject === peer.stream) return
      element.srcObject = peer.stream ?? null
      void element.play().catch(() => { if (element.isConnected) setBlocked(true) })
    }} />)}</div>
  </section>
}