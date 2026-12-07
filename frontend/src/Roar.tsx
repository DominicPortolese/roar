import { ArrowRight, AudioLines, Check, Copy, LogOut, Play, Users, Volume2, VolumeX } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Capture } from './Capture'
import { Showcase, scoreTier } from './Showcase'
import type { ReplayItem, VoteTier } from './Showcase'
import { ShowcaseVoice } from './ShowcaseVoice'
import { Solo } from './Solo'
import { gameSound, muteGameSounds, unlockGameSounds } from './gameSound'
import { apiOrigin, lobbyRequestTimeout, message, reportVisit, request, RequestError, usageEnabled } from './roomApi'
import type { ReferenceAsset } from './roomApi'

type Session = { code: string; playerId: string; playerToken: string; hostToken?: string }
type Player = { id: string; name: string; active: boolean; total: number; rank: number; roundRank: number | null; points: number | null; missing: boolean; scoringError: boolean }
type Room = {
  code: string; phase: 'lobby' | 'recording' | 'voting' | 'scoring' | 'results' | 'finished'; round: number; rounds: number
  players: Player[]; submitted: boolean; submissionCount: number; remainingSeconds: number
  provider: 'simulated' | 'baseline' | 'yamnet' | 'yamnet-contrast'; reference: ReferenceAsset | null; referenceCount: number
  clipSeconds: number; replayWindowSeconds: number; replays: ReplayItem[]
  quickPlay: boolean; startVotes: number; votedToStart: boolean
  myVotes: Partial<Record<string, VoteTier>>; tiebreakUsed: boolean
}
type HostAction = 'start' | 'close' | 'next' | 'end'
type Fixture = 'standard' | 'alternate'

const storageKey = 'roar.local.session'

function saveSession(session: Session | null) {
  try {
    if (session) sessionStorage.setItem(storageKey, JSON.stringify(session))
    else sessionStorage.removeItem(storageKey)
  } catch { /* The game can continue without refresh recovery. */ }
}

function readSession(): Session | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as Session | null
    return saved?.code && saved.playerToken ? saved : null
  } catch { return null }
}

function post(body: object, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }
}

export default function Roar() {
  const [roomInput, setRoomInput] = useState(() => (new URLSearchParams(location.search).get('room') ?? '').toUpperCase())
  const [mode, setMode] = useState<'create' | 'join' | 'quick' | 'solo'>(() => new URLSearchParams(location.search).has('room') ? 'join' : 'create')
  const [solo, setSolo] = useState(false)
  const [name, setName] = useState('')
  const [session, setSession] = useState(readSession)
  const [room, setRoom] = useState<Room | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState(false)
  const [slowEntry, setSlowEntry] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [fixture, setFixture] = useState<Fixture>('standard')
  const [muted, setMuted] = useState(false)
  const [dismissedShowcase, setDismissedShowcase] = useState<string | null>(null)
  const roundKey = room ? `${room.code}:${room.round}` : null
  const showcasing = Boolean(room?.replays.length && dismissedShowcase !== roundKey)

  useEffect(() => { void reportVisit() }, [])

  useEffect(() => {
    if (room?.phase === 'recording') gameSound('round')
  }, [room?.code, room?.round, room?.phase])

  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    let timer: number | undefined
    async function poll(current: Session) {
      let delay = 1800
      try {
        const result = await request(`/${current.code}`, { headers: { 'X-Roar-Session': current.playerToken }, signal: controller.signal })
        const snapshot = await result.json() as Room
        if (controller.signal.aborted) return
        setRoom(snapshot)
        if (snapshot.phase === 'recording' || snapshot.phase === 'voting' || snapshot.phase === 'scoring') delay = 800
      } catch (problem) {
        if (controller.signal.aborted) return
        setError(message(problem))
        if (problem instanceof RequestError && [403, 404].includes(problem.status)) {
          saveSession(null)
          setSession(null)
          setRoom(null)
          return
        }
      }
      timer = window.setTimeout(() => void poll(current), delay)
    }
    void poll(session)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [session, refresh])

  async function act(operation: () => Promise<void>) {
    setPending(true)
    setError('')
    try { await operation(); return true } catch (problem) { setError(message(problem)); return false } finally { setPending(false) }
  }

  function enter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    if (mode === 'solo') { setError(''); setSolo(true); return }
    void act(async () => {
      const path = mode === 'quick' ? '/quick-play' : mode === 'join' ? `/${roomInput}/join` : ''
      const signal = AbortSignal.timeout(lobbyRequestTimeout)
      const notice = window.setTimeout(() => setSlowEntry(true), 4000)
      try {
        const result = await request(path, { ...post({ name }), signal })
        const joined = await result.json() as Session
        saveSession(joined)
        setSession(joined)
        setCopied(false)
      } catch (problem) {
        if (signal.aborted) throw new Error('The game server took too long to respond. Try again.')
        if (problem instanceof TypeError) {
          throw new Error(apiOrigin
            ? 'Could not reach the game server. Check your connection and try again.'
            : 'Could not reach the local game server. Check that it is running and try again.')
        }
        throw problem
      } finally {
        window.clearTimeout(notice)
        setSlowEntry(false)
      }
    })
  }

  function exit() {
    saveSession(null)
    setSession(null)
    setRoom(null)
    const url = new URL(location.href)
    url.searchParams.delete('room')
    history.replaceState(null, '', url)
  }

  function host(action: HostAction) {
    if (!session?.hostToken || !room) return
    const token = session.hostToken
    void act(async () => {
      await request(`/${session.code}/host`, post({ action, round: room.round }, { 'X-Roar-Host': token }))
      if (action === 'end') exit()
      else { setFixture('standard'); setRefresh(value => value + 1) }
    })
  }

  function playerAction(action: 'vote-start' | 'next' | 'leave') {
    if (!session || !room) return
    const path = action === 'next' ? `quick-next/${room.round}` : action
    void act(async () => {
      await request(`/${session.code}/${path}`, post({}, { 'X-Roar-Session': session.playerToken }))
      if (action === 'leave') { exit(); return }
      if (action === 'next') setFixture('standard')
      setRefresh(value => value + 1)
    })
  }

  function submit() {
    if (!session || !room) return
    void act(async () => {
      await request(`/${session.code}/submit`, post({ round: room.round, fixture }, { 'X-Roar-Session': session.playerToken }))
      setRoom(previous => previous?.round === room.round ? { ...previous, submitted: true } : previous)
      setRefresh(value => value + 1)
    })
  }

  function upload(clip: Blob) {
    if (!session || !room) return Promise.resolve(false)
    return act(async () => {
      await request(`/${session.code}/capture/${room.round}`, {
        method: 'POST', headers: { 'Content-Type': 'audio/wav', 'X-Roar-Session': session.playerToken }, body: clip,
      })
      setRoom(previous => previous?.round === room.round ? { ...previous, submitted: true } : previous)
      setRefresh(value => value + 1)
    })
  }

  function vote(memberId: string, tier: VoteTier) {
    if (!session || room?.phase !== 'voting' || pending) return Promise.resolve(false)
    return act(async () => {
      await request(`/${session.code}/vote-attempt`, {
        ...post({ round: room.round, memberId, tier }, { 'X-Roar-Session': session.playerToken }),
        signal: AbortSignal.timeout(10_000),
      })
      setRoom(previous => previous?.code === room.code && previous.round === room.round && previous.phase === 'voting'
        ? { ...previous, myVotes: { ...previous.myVotes, [memberId]: tier } } : previous)
      setRefresh(value => value + 1)
    })
  }

  const voting = room?.phase === 'voting'
  const results = room?.phase === 'results' || room?.phase === 'finished'
  const joined = Boolean(session && room)
  const heading = solo ? 'Solo play' : !room ? 'Find your room' : room.phase === 'lobby' ? room.quickPlay ? 'Quick Play lobby' : 'The lobby' : room.phase === 'recording' ? 'Make some noise' : voting ? 'Rate the attempts' : showcasing ? 'Take the stage' : room.phase === 'scoring' ? 'Round closed' : room.phase === 'finished' ? 'Final standings' : 'Round results'

  return (
    <div onClickCapture={event => {
      if (!(event.target instanceof Element)) return
      const button = event.target.closest('button')
      if (!button || button.disabled || button.classList.contains('sound-toggle') || button.hasAttribute('data-silent-click') || event.currentTarget.querySelector('[data-mic-busy="true"]')) return
      unlockGameSounds()
      gameSound('click')
    }}>
      <header className="masthead"><div className="shell header-inner">
        <div className="wordmark"><span className="brand-mark"><AudioLines size={23} aria-hidden="true" /></span>ROAR<span className="brand-bang" aria-hidden="true">!</span></div>
        <div className="header-tools">
          <span className="environment"><span aria-hidden="true" /> {room?.provider === 'simulated' ? 'LOCAL TEST MODE' : apiOrigin ? 'PUBLIC PLAYTEST' : 'LOCAL PROTOTYPE'}</span>
          <button className="icon-button sound-toggle" title={muted ? 'Enable sound effects' : 'Mute sound effects'} aria-label="Mute sound effects" aria-pressed={muted} onClick={() => {
            muteGameSounds(!muted)
            setMuted(!muted)
            if (muted) unlockGameSounds()
          }}>{muted ? <VolumeX size={19} /> : <Volume2 size={19} />}</button>
        </div>
      </div></header>
      <main className="shell layout" data-view={solo ? 'solo' : !session ? 'entry' : room?.phase ?? 'connecting'}>
        <section className="main-view" aria-labelledby="view-title">
          <div className="section-index"><span>{solo ? 'SINGLE-PLAYER' : room?.round ? `ROUND ${room.round} / ${room.rounds}` : 'GAME ROOM'}</span>
            {room && (room.phase === 'recording' || voting) && <span className="countdown" aria-label="Time remaining">{Math.ceil(room.remainingSeconds)}s</span>}
          </div>
          <h1 id="view-title">{heading}</h1>
          {error && <p role="alert" className="notice error">{error}</p>}
          {solo && <Solo onExit={() => setSolo(false)} />}
          {!session && !solo && <form onSubmit={enter} className="entry">
            <div className="segments" aria-label="Room action">
              <button type="button" disabled={pending} aria-pressed={mode === 'solo'} onClick={() => setMode('solo')}>Solo</button>
              <button type="button" disabled={pending} aria-pressed={mode === 'quick'} onClick={() => setMode('quick')}>Quick Play</button>
              <button type="button" disabled={pending} aria-pressed={mode === 'create'} onClick={() => setMode('create')}>Create</button>
              <button type="button" disabled={pending} aria-pressed={mode === 'join'} onClick={() => setMode('join')}>Join</button>
            </div>
            {mode !== 'solo' && <label>Display name<input required maxLength={24} autoComplete="nickname" placeholder="Your name" value={name} onChange={event => setName(event.target.value)} /></label>}
            {mode === 'join' && <label>Room code<input className="code-input" required pattern="[A-HJ-NP-Z2-9]{6}" maxLength={6} autoComplete="off" placeholder="ABC234" value={roomInput} onChange={event => setRoomInput(event.target.value.toUpperCase())} /></label>}
            <button type="submit" className="primary action" disabled={pending}>
              {pending ? (mode === 'quick' ? 'Finding a lobby...' : mode === 'create' ? 'Creating room...' : 'Joining room...')
                : (mode === 'solo' ? 'Start solo game' : mode === 'quick' ? 'Find a lobby' : mode === 'create' ? 'Create room' : 'Join room')}
              <ArrowRight size={19} />
            </button>
            <p role="status" className="muted" hidden={!pending}>
              {pending ? (slowEntry && apiOrigin ? 'The game server may be waking up. The first request after idle can take around 30 seconds.' : 'Connecting to the game server...') : ''}
            </p>
          </form>}
          {session && !room && <p role="status" className="muted">Connecting to room {session.code}...</p>}
          {session && room?.phase === 'lobby' && <div className="lobby">
            {room.quickPlay ? <div className="room-ticket"><div><span>START VOTES</span><strong role="status" aria-label="Start votes">{room.startVotes} / 2</strong></div></div> : <div className="room-ticket"><div><span>ROOM CODE</span><strong>{room.code}</strong></div>
              <button className="icon-button" title={copied ? 'Link copied' : 'Copy room link'} aria-label={copied ? 'Link copied' : 'Copy room link'} onClick={() => void act(async () => {
                const url = new URL(location.origin + location.pathname)
                url.searchParams.set('room', room.code)
                await navigator.clipboard.writeText(url.toString())
                setCopied(true)
              })}>{copied ? <Check size={21} /> : <Copy size={21} />}</button>
            </div>}
            {room.provider !== 'simulated' && <p className="muted">{room.rounds} rounds / {room.referenceCount} reference sounds available</p>}
            {room.quickPlay ? <button className="primary action" disabled={pending || room.votedToStart} onClick={() => playerAction('vote-start')}>
              {room.votedToStart ? 'Vote counted' : 'Vote to start'}{room.votedToStart ? <Check size={19} /> : <ArrowRight size={19} />}
            </button> : session.hostToken ? <button className="primary action" disabled={pending} onClick={() => host('start')}>Start game<ArrowRight size={19} /></button> : <p role="status" className="muted">Waiting for the host to start.</p>}
          </div>}
          {session && room?.phase === 'recording' && <>
            <Capture key={roundKey} reference={room.reference} clipSeconds={room.clipSeconds} pending={pending}
              submitted={room.submitted} expired={room.remainingSeconds <= 0} replayWindowSeconds={room.replayWindowSeconds}
              onError={setError} onSave={upload} load={async signal => (await request(`/${session.code}/reference/${room.round}`, {
                headers: { 'X-Roar-Session': session.playerToken }, signal,
              })).blob()} />
            {room.provider === 'simulated' && <div className="fixture">
              {room.submitted ? <p role="status" className="notice"><Check size={18} /> Fixture submitted</p> : <>
                <div className="segments" aria-label="Test fixture">
                  <button aria-pressed={fixture === 'standard'} onClick={() => setFixture('standard')}>Fixture A</button>
                  <button aria-pressed={fixture === 'alternate'} onClick={() => setFixture('alternate')}>Fixture B</button>
                </div>
                <button className="primary" disabled={pending || room.remainingSeconds <= 0} onClick={submit}>Submit fixture<ArrowRight size={18} /></button>
              </>}
            </div>}
            {session.hostToken && <button className="text-button" disabled={pending} onClick={() => host('close')}>Close round early</button>}
          </>}
          {voting && !showcasing && <div className="round-results">
            <p role="status" className="notice">{room.replays.some(clip => clip.id !== session?.playerId && !room.myVotes[clip.id])
              ? 'Voting is still open.' : 'Waiting for the room to finish voting.'}</p>
            <button className="text-button" onClick={() => setDismissedShowcase(null)}><Play size={16} /> Review attempts</button>
          </div>}
          {room?.phase === 'scoring' && <p role="status" className="notice"><AudioLines size={18} /> Breaking a voting tie...</p>}
          {session && room && showcasing && <ShowcaseVoice key={`voice:${roundKey}`} code={session.code} round={room.round}
            player={session.playerId} token={session.playerToken} />}
          {session && room && showcasing && <Showcase key={roundKey} clips={room.replays} reference={room.reference} players={room.players} scored={results}
            voting={voting ? { viewer: session.playerId, votes: room.myVotes, pending, submit: vote } : undefined} onFinish={() => {
            setDismissedShowcase(roundKey)
            gameSound('finish')
          }} load={async (id, signal) => {
            const response = await request(`/${session.code}/replay/${room.round}/${id}`, {
              headers: { 'X-Roar-Session': session.playerToken }, signal,
            })
            return response.blob()
          }} />}
          {room && results && !showcasing && <div className="round-results">
            <p className="muted">{room.provider === 'simulated' ? 'Simulated points' : room.tiebreakUsed
              ? `${room.provider === 'baseline' ? 'Audio' : 'AI'} tiebreak applied to round placement` : 'Player ratings'}</p>
            <ul>{[...room.players].sort((first, second) => (first.roundRank ?? Infinity) - (second.roundRank ?? Infinity)).map(player => <li key={player.id}>
              <span>{player.roundRank !== null && <small>#{player.roundRank} </small>}{player.name}</span>
              <strong>{player.points !== null ? `${scoreTier(player.points).label}${player.points >= 50 ? ` ${player.points}` : ''}` : player.missing ? 'No submission' : room.provider === 'simulated' ? '--' : 'No votes'}</strong>
            </li>)}</ul>
            {room.replays.length > 0 && <button className="text-button" onClick={() => setDismissedShowcase(null)}><Play size={16} /> Replay showcase</button>}
            {session?.hostToken && <button className="primary action" disabled={pending} onClick={() => host(room.phase === 'finished' ? 'end' : 'next')}>{room.phase === 'finished' ? 'Close room' : 'Next round'}<ArrowRight size={19} /></button>}
            {room.quickPlay && <button className="primary action" disabled={pending} onClick={() => playerAction(room.phase === 'finished' ? 'leave' : 'next')}>
              {room.phase === 'finished' ? 'Back to Quick Play' : 'Next round'}<ArrowRight size={19} />
            </button>}
          </div>}
        </section>
        {solo ? null : !session ? <div className="mascot" aria-hidden="true">
          <img src="/roar-mascot.svg" width="520" height="410" alt="" />
        </div> : <aside className="side-view" aria-label={results && !showcasing ? 'Leaderboard' : 'Players'}>
          <div className="aside-title"><Users size={19} /><h2>{results && !showcasing ? 'Leaderboard' : 'Players'}</h2><span>{room?.players.filter(player => player.active).length ?? 0} / 8</span></div>
          {room ? <ul className="roster">{(showcasing ? [...room.players].sort((first, second) => first.name.localeCompare(second.name)) : room.players).map((player, index) => <li key={player.id}>
            <span className="position">{String(results && !showcasing ? player.rank : index + 1).padStart(2, '0')}</span>
            <span className="player-name">{player.name}{!player.active && <small> (left)</small>}{session?.playerId === player.id && <small> (you)</small>}</span>
            {results && !showcasing && player.total > 0 && <strong>{player.total}</strong>}
          </li>)}</ul> : <div className="empty-roster" aria-hidden="true"><div /><div /><div /></div>}
          {room?.phase === 'recording' && <p className="muted">{room.submissionCount} submitted</p>}
          {session && <button className="text-button leave" disabled={pending} onClick={() => {
            if (session.hostToken && room) { host('end'); return }
            if (!joined) { exit(); return }
            playerAction('leave')
          }}><LogOut size={16} />{session.hostToken && room ? 'End room' : 'Leave room'}</button>}
        </aside>}
      </main>
      <footer className="shell footer"><span>{usageEnabled ? 'ROAR / ANONYMOUS USAGE COUNTS' : 'ROAR / PROTOTYPE'}</span>{room && <span>{room.provider === 'simulated' ? 'SIMULATED' : 'PLAYER VOTING'}</span>}</footer>
    </div>
  )
}