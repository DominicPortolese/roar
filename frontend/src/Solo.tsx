import { ArrowRight, LogOut, Play, RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Capture } from './Capture'
import { gameSound } from './gameSound'
import { lobbyRequestTimeout, message, request, RequestError } from './roomApi'
import type { ReferenceAsset } from './roomApi'
import { Showcase, scoreTier } from './Showcase'

type Prompt = ReferenceAsset & { id: number }
type Catalog = { prompts: Prompt[]; clipSeconds: number }

export function Solo({ onExit }: { onExit: () => void }) {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [retry, setRetry] = useState(0)
  const [phase, setPhase] = useState<'recording' | 'scoring' | 'showcase' | 'results'>('recording')
  const [clips, setClips] = useState<Blob[]>([])
  const [points, setPoints] = useState<number[]>([])
  const [redo, setRedo] = useState<number | null>(null)
  const [startAt, setStartAt] = useState(0)
  const [error, setError] = useState('')
  const scoring = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(lobbyRequestTimeout)])
    void request('/solo', { signal }).then(response => response.json() as Promise<Catalog>).then(data => {
      if (!controller.signal.aborted) setCatalog(data)
    }).catch(problem => { if (!controller.signal.aborted) setError(message(problem)) })
    return () => controller.abort()
  }, [retry])

  useEffect(() => () => scoring.current?.abort(), [])

  async function scoreAll(attempts: Blob[], previous: number[]) {
    if (!catalog || scoring.current) return
    const controller = new AbortController()
    scoring.current = controller
    setPhase('scoring')
    setRedo(null)
    setError('')
    const next = [...previous]
    try {
      for (let index = next.length; index < catalog.prompts.length; index++) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(lobbyRequestTimeout)])
        const response = await request(`/solo/score/${catalog.prompts[index].id}`, {
          method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: attempts[index], signal,
        })
        const result = await response.json() as { points: number }
        if (controller.signal.aborted) return
        next.push(result.points)
        setPoints([...next])
      }
      setStartAt(0)
      setPhase('showcase')
    } catch (problem) {
      if (controller.signal.aborted) return
      setError(message(problem))
      if (problem instanceof RequestError && problem.status === 422) {
        setRedo(next.length)
        setPhase('recording')
      }
    } finally {
      scoring.current = null
    }
  }

  const index = redo ?? clips.length
  const prompt = catalog?.prompts[index]
  const total = points.reduce((sum, award) => sum + award, 0)

  function replay(from: number) {
    setStartAt(from)
    setPhase('showcase')
  }

  return <div className="solo">
    {error && <p role="alert" className="notice error">{error}</p>}
    {!catalog && (error ? <button className="secondary" onClick={() => { setError(''); setRetry(attempt => attempt + 1) }}><RotateCcw size={17} /> Try again</button>
      : <p role="status" className="notice">Getting your animal prompts...</p>)}
    {catalog && prompt && phase === 'recording' && <>
      <p className="showcase-counter" role="status">{redo === null ? 'PROMPT' : 'RECORD AGAIN'} {index + 1} / {catalog.prompts.length}</p>
      <h2>{prompt.label}</h2>
      <Capture key={prompt.id} reference={prompt} clipSeconds={catalog.clipSeconds} onError={setError}
        load={async signal => (await request(`/solo/reference/${prompt.id}`, { signal })).blob()}
        saveLabel={redo !== null ? 'Replace attempt' : index === catalog.prompts.length - 1 ? 'Finish and score' : 'Save and continue'}
        onSave={async clip => {
          const saved = [...clips]
          saved[index] = clip
          setClips(saved)
          setError('')
          if (saved.length === catalog.prompts.length) void scoreAll(saved, points)
          return true
        }} />
    </>}
    {catalog && phase === 'scoring' && (error
      ? <button className="secondary" onClick={() => void scoreAll(clips, points)}><RotateCcw size={17} /> Retry scoring</button>
      : <p role="status" className="notice">Scoring attempts... {points.length} / {catalog.prompts.length}</p>)}
    {catalog && phase === 'showcase' && <Showcase title="Solo showcase" startAt={startAt} scored
      clips={catalog.prompts.map((asset, attempt) => ({ id: String(attempt), name: asset.label, reference: asset }))}
      players={points.map((award, attempt) => ({ id: String(attempt), points: award, scoringError: false }))}
      load={async id => clips[Number(id)]} onFinish={() => { setPhase('results'); gameSound('finish') }} />}
    {catalog && phase === 'results' && <div className="round-results">
      <h2>{total > 0 ? `Total: ${total} points` : 'No points awarded'}</h2>
      <ul>{catalog.prompts.map((asset, attempt) => <li key={asset.id}>
        <button className="text-button solo-replay" onClick={() => replay(attempt)}><Play size={16} />{asset.label}</button>
        <strong>{scoreTier(points[attempt]).label}{points[attempt] >= 50 ? ` ${points[attempt]}` : ''}</strong>
      </li>)}</ul>
      <button className="primary action" onClick={() => replay(0)}>Replay showcase <ArrowRight size={18} /></button>
    </div>}
    <button className="text-button leave" onClick={onExit}><LogOut size={16} /> Back to game modes</button>
  </div>
}