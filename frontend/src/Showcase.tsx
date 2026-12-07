import { AudioLines, Play, Pause, Share2, SkipForward, Sparkles } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { animalPicture } from './animalPictures'
import { gameSound } from './gameSound'
import type { ReferenceAsset } from './roomApi'
import { ShareCard } from './ShareCard'

export type ReplayItem = { id: string; name: string; reference?: ReferenceAsset | null }
type Result = { id: string; points: number | null; scoringError: boolean; roundRank?: number | null }
type Stage = 'loading' | 'playing' | 'paused' | 'blocked' | 'score'

const tiers = [
  { min: 90, label: 'Perfect!!!', color: 'perfect' },
  { min: 80, label: 'Amazing!', color: 'amazing' },
  { min: 70, label: 'Great!', color: 'great' },
  { min: 60, label: 'Good!', color: 'good' },
  { min: 50, label: 'Okay', color: 'okay' },
  { min: 0, label: 'What?', color: 'what' },
] as const

const voteTiers = [...tiers].reverse().filter(tier => tier.color !== 'what')
export type VoteTier = (typeof voteTiers)[number]['color']
type Voting = {
  viewer: string
  votes: Partial<Record<string, VoteTier>>
  pending: boolean
  submit: (id: string, tier: VoteTier) => Promise<boolean>
}

export function scoreTier(points: number) {
  return tiers.find(tier => points >= tier.min) ?? tiers[tiers.length - 1]
}

type ShowcaseProps = {
  clips: ReplayItem[]
  reference?: ReferenceAsset | null
  title?: string
  startAt?: number
  players: Result[]
  scored: boolean
  voting?: Voting
  load: (id: string, signal: AbortSignal) => Promise<Blob>
  onFinish: () => void
}

function Attempt({ item, index, count, result, scored, voting, load, onNext, onFinish }: {
  item: ReplayItem; index: number; count: number; result: Result | undefined; scored: boolean
  voting?: Voting; load: ShowcaseProps['load']; onNext: () => void; onFinish: () => void
}) {
  const [stage, setStage] = useState<Stage>('loading')
  const [unavailable, setUnavailable] = useState(false)
  const [clip, setClip] = useState<Blob | null>(null)
  const [sharing, setSharing] = useState(false)
  const [shareFocused, setShareFocused] = useState(false)
  const audio = useRef<HTMLAudioElement>(null)
  const skip = useEffectEvent(onNext)
  const fetchClip = useEffectEvent(load)
  const points = result?.points ?? null
  const tier = points === null ? undefined : scoreTier(points)
  const reveal = stage === 'score' && scored
  const picture = animalPicture(item.reference?.animal)
  const ownAttempt = voting?.viewer === item.id
  const savedVote = voting?.votes[item.id]
  const savedLabel = voteTiers.find(choice => choice.color === savedVote)?.label
  const voteLabel = ownAttempt ? 'Your attempt' : savedLabel ? `Voted: ${savedLabel}` : 'Rate this attempt'
  const showBallot = voting && !ownAttempt && !savedVote && stage === 'score' && !unavailable
  const pointLabel = result?.roundRank === undefined ? `${points} / 100` : `${points} pts`

  async function play(element: HTMLAudioElement, signal?: AbortSignal) {
    try {
      await element.play()
      if (!signal?.aborted) setStage('playing')
    } catch (error) {
      if (signal?.aborted) return
      if (error instanceof DOMException && error.name === 'NotAllowedError') setStage('blocked')
      else { setUnavailable(true); setStage('score') }
    }
  }

  useEffect(() => {
    const element = audio.current
    if (!element) return
    const controller = new AbortController()
    let url: string | undefined
    const timeout = window.setTimeout(() => {
      controller.abort()
      setUnavailable(true)
      setStage('score')
    }, 6000)
    gameSound('slide')
    void fetchClip(item.id, controller.signal).then(blob => {
      if (controller.signal.aborted) return
      window.clearTimeout(timeout)
      setClip(blob)
      url = URL.createObjectURL(blob)
      element.src = url
      void play(element, controller.signal)
    }).catch(() => {
      if (controller.signal.aborted) return
      window.clearTimeout(timeout)
      setUnavailable(true)
      setStage('score')
    })
    return () => {
      controller.abort()
      window.clearTimeout(timeout)
      element.pause()
      element.removeAttribute('src')
      element.load()
      if (url) URL.revokeObjectURL(url)
    }
  }, [item.id])

  useEffect(() => {
    if (reveal && points !== null) gameSound('reveal', tier?.min ?? 0)
  }, [reveal, points, tier?.min])

  useEffect(() => {
    if (!reveal || sharing || shareFocused) return
    const timer = window.setTimeout(() => skip(), count > 4 ? 1600 : 3000)
    return () => window.clearTimeout(timer)
  }, [reveal, sharing, shareFocused, count])

  function toggleAudio() {
    const element = audio.current
    if (!element) return
    if (stage === 'playing') { element.pause(); setStage('paused'); return }
    if (stage === 'score') element.currentTime = 0
    void play(element)
  }

  return (
    <div className="showcase-slide" data-tier={reveal ? tier?.color : undefined} data-picture={Boolean(picture)}>
      {picture && <figure className="showcase-picture">
        <img src={picture.src} alt={picture.alt} style={{ objectPosition: `center ${picture.focusY * 100}%` }} />
        <figcaption>{picture.credit} / Unsplash</figcaption>
      </figure>}
      <div className="showcase-details">
      <p className="showcase-counter">ATTEMPT {index + 1} / {count}</p>
      <h3>{item.name}</h3>
      {item.reference && item.reference.label !== item.name && <p className="showcase-animal">{item.reference.label}</p>}
      <audio ref={audio} onEnded={() => setStage('score')} onError={() => {
        if (!audio.current?.getAttribute('src')) return
        setUnavailable(true)
        setStage('score')
      }} />
      <div className="showcase-display" aria-live="polite">
        {reveal ? <div className="showcase-score">
          <strong>{tier?.label ?? (result?.scoringError ? 'Could not score' : result?.roundRank === null ? 'No votes' : 'No score')}</strong>
          {points !== null && points >= 50 && <span><Sparkles size={19} aria-hidden="true" /> {pointLabel}</span>}
          {result?.roundRank != null && <span>Round #{result.roundRank}</span>}
        </div> : <div className="showcase-audio" data-playing={stage === 'playing'}>
          <AudioLines size={30} aria-hidden="true" />
          <span>{stage === 'loading' ? 'Loading attempt...' : stage === 'blocked' ? 'Ready to play' : stage === 'paused' ? 'Paused' : stage === 'score' ? voting ? unavailable ? 'No audio to rate' : voteLabel : 'Awaiting results...' : 'Now playing'}</span>
        </div>}
      </div>
      {showBallot && <div className="vote-tiers" role="group" aria-label={`Rate ${item.name}'s attempt`}>
        {voteTiers.map(choice => <button key={choice.color} className="secondary" data-vote-tier={choice.color} disabled={voting.pending}
          onClick={() => void voting.submit(item.id, choice.color).then(saved => { if (saved) onNext() })}>{choice.label.replace(/[!?]+$/, '')}</button>)}
      </div>}
      {unavailable && <p className="muted">Audio unavailable</p>}
      <div className="showcase-controls">
        {(stage === 'playing' || stage === 'blocked' || stage === 'paused' || (voting && stage === 'score' && !unavailable)) &&
          <button className="secondary" onClick={toggleAudio}>{stage === 'playing' ? <Pause size={16} /> : <Play size={16} />}{stage === 'playing' ? 'Pause attempt' : stage === 'score' ? 'Replay attempt' : 'Play attempt'}</button>}
        {clip && <button className="secondary" aria-expanded={sharing} aria-controls={sharing ? 'attempt-share' : undefined}
          onFocus={() => setShareFocused(true)} onBlur={() => setShareFocused(false)}
          onClick={() => {
            if (!sharing && stage === 'playing') { audio.current?.pause(); setStage('paused') }
            setSharing(open => !open)
          }}><Share2 size={16} />{sharing ? 'Close share' : 'Share'}</button>}
        <button className="icon-button" aria-label="Skip attempt" title="Skip attempt" disabled={voting?.pending} onClick={onNext}><SkipForward size={18} /></button>
        <button className="text-button" disabled={voting?.pending} onClick={onFinish}>{voting ? 'Back to room' : 'Skip showcase'}</button>
      </div>
      {sharing && clip && <ShareCard clip={clip} details={{ name: item.name, label: item.reference?.label, picture,
        score: reveal && tier ? `${tier.label}${points !== null && points >= 50 ? ` ${pointLabel}` : ''}` : undefined }} />}
      </div>
    </div>
  )
}

export function Showcase({ clips, reference, title = 'Round showcase', startAt = 0, players, scored, voting, load, onFinish }: ShowcaseProps) {
  const [index, setIndex] = useState(startAt)
  const item = clips[index]
  if (!item) return null
  return <section className="showcase" aria-labelledby="showcase-title">
    <h2 id="showcase-title">{title}</h2>
    <Attempt key={item.id} item={{ ...item, reference: item.reference ?? reference }} index={index} count={clips.length} scored={scored} voting={voting} load={load}
      result={players.find(player => player.id === item.id)} onFinish={onFinish}
      onNext={() => index + 1 < clips.length ? setIndex(index + 1) : onFinish()} />
  </section>
}