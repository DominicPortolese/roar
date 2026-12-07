import { message, request, RequestError } from './roomApi'

type Description = { type: 'offer' | 'answer'; sdp: string }
type Signal = Description & { target: string; joinId: string }
type Remote = { id: string; joinId: string; description: Description | null }
type Snapshot = { peers: Remote[]; iceServers: RTCIceServer[] }
type Peer = {
  joinId: string
  connection: RTCPeerConnection
  received: boolean
  stream?: MediaStream
  failed: boolean
}

export type VoicePeer = { id: string; stream?: MediaStream; connected: boolean; failed: boolean }
type VoiceOptions = {
  path: string
  player: string
  token: string
  onPeers: (peers: VoicePeer[]) => void
  onProblem: (problem: string) => void
}

function waitForIce(connection: RTCPeerConnection, signal: AbortSignal) {
  if (connection.iceGatheringState === 'complete' || signal.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const done = () => {
      window.clearTimeout(timer)
      connection.removeEventListener('icegatheringstatechange', gathered)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const gathered = () => { if (connection.iceGatheringState === 'complete') done() }
    const timer = window.setTimeout(done, 5000)
    connection.addEventListener('icegatheringstatechange', gathered)
    signal.addEventListener('abort', done, { once: true })
  })
}

export class VoiceChat {
  private readonly joinId = crypto.randomUUID()
  private readonly controller = new AbortController()
  private readonly peers = new Map<string, Peer>()
  private readonly outgoing = new Map<string, Signal>()
  private stream?: MediaStream
  private timer?: number
  private syncing = false
  private failures = 0
  private readonly options: VoiceOptions

  constructor(options: VoiceOptions) { this.options = options }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      throw new Error('Voice chat needs microphone and WebRTC support on HTTPS or localhost.')
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    } })
    if (this.controller.signal.aborted) { stream.getTracks().forEach(track => track.stop()); return }
    this.stream = stream
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => this.options.onProblem('Microphone disconnected. Join voice again.'), { once: true })
    }
    this.syncing = true
    void this.poll()
  }

  mute(muted: boolean) {
    this.stream?.getAudioTracks().forEach(track => { track.enabled = !muted })
  }

  close() {
    if (this.controller.signal.aborted) return
    this.controller.abort()
    window.clearTimeout(this.timer)
    this.stream?.getTracks().forEach(track => track.stop())
    for (const id of this.peers.keys()) this.drop(id)
    if (this.syncing) {
      void this.send({ joinId: this.joinId, leave: true }, { keepalive: true, signal: AbortSignal.timeout(3000) }).catch(() => undefined)
    }
  }

  private send(body: object, options: RequestInit) {
    return request(this.options.path, { ...options, method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Roar-Session': this.options.token,
    }, body: JSON.stringify(body) })
  }

  private async poll() {
    const abort = this.controller.signal
    const descriptions = [...this.outgoing.values()]
    try {
      const response = await this.send({ joinId: this.joinId, descriptions }, {
        signal: AbortSignal.any([abort, AbortSignal.timeout(4000)]),
      })
      const snapshot = await response.json() as Snapshot
      if (abort.aborted) return
      for (const description of descriptions) {
        if (this.outgoing.get(description.target) === description) this.outgoing.delete(description.target)
      }
      for (const [id, peer] of this.peers) {
        if (!snapshot.peers.some(remote => remote.id === id && remote.joinId === peer.joinId)) this.drop(id)
      }
      for (const remote of snapshot.peers) this.updatePeer(remote, snapshot.iceServers)
      this.publishPeers()
      this.failures = 0
    } catch (error) {
      if (abort.aborted) return
      const sessionError = error instanceof RequestError && [403, 404, 409, 413, 422].includes(error.status)
      if (sessionError || ++this.failures >= 3) {
        this.options.onProblem(sessionError ? message(error) : 'Voice chat disconnected. Join again to retry.')
        return
      }
    }
    if (!abort.aborted) this.timer = window.setTimeout(() => void this.poll(), 1000)
  }

  private drop(id: string) {
    const peer = this.peers.get(id)
    this.peers.delete(id)
    this.outgoing.delete(id)
    if (peer) {
      peer.connection.ontrack = null
      peer.connection.onconnectionstatechange = null
      peer.connection.close()
    }
  }

  private publishPeers() {
    if (this.controller.signal.aborted) return
    this.options.onPeers([...this.peers].map(([id, peer]) => ({ id, stream: peer.stream,
      connected: peer.connection.connectionState === 'connected',
      failed: peer.failed || peer.connection.connectionState === 'failed',
    })))
  }

  private updatePeer(remote: Remote, iceServers: RTCIceServer[]) {
    let peer = this.peers.get(remote.id)
    if (!peer) {
      const connection = new RTCPeerConnection({ iceServers })
      const created: Peer = { joinId: remote.joinId, connection, received: false, failed: false }
      this.peers.set(remote.id, created)
      if (this.stream) {
        for (const track of this.stream.getAudioTracks()) connection.addTrack(track, this.stream)
      }
      connection.ontrack = event => {
        if (event.track.kind !== 'audio') return
        created.stream = event.streams[0] ?? new MediaStream([event.track])
        this.publishPeers()
      }
      connection.onconnectionstatechange = () => this.publishPeers()
      peer = created
      if (this.options.player < remote.id) void this.negotiate(remote.id, peer)
    }
    if (remote.description && !peer.received) {
      peer.received = true
      void this.negotiate(remote.id, peer, remote.description)
    }
  }

  private async negotiate(id: string, peer: Peer, remote?: Description) {
    const connection = peer.connection
    try {
      if (remote) await connection.setRemoteDescription(remote)
      if (remote?.type === 'answer') return
      const local = remote ? await connection.createAnswer() : await connection.createOffer()
      await connection.setLocalDescription(local)
      await waitForIce(connection, this.controller.signal)
      const description = connection.localDescription
      if (description?.sdp && this.peers.get(id) === peer && !this.controller.signal.aborted) {
        this.outgoing.set(id, { target: id, joinId: peer.joinId, type: remote ? 'answer' : 'offer', sdp: description.sdp })
      }
    } catch {
      if (this.peers.get(id) !== peer || this.controller.signal.aborted) return
      peer.failed = true
      this.publishPeers()
    }
  }
}