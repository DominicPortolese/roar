import { Download, Film, Link2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { message } from './roomApi'
import { makeAttemptVideo } from './shareVideo'
import type { VideoDetails } from './shareVideo'

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

export function ShareCard({ clip, details }: { clip: Blob; details: Omit<VideoDetails, 'site'> }) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const task = useRef<AbortController | null>(null)
  const site = new URL(location.pathname, location.origin).href

  useEffect(() => () => task.current?.abort(), [])

  async function saveVideo() {
    if (task.current) return
    const controller = new AbortController()
    task.current = controller
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])
      const video = await makeAttemptVideo(clip, { ...details, site }, signal)
      if (signal.aborted) return
      const format = video.type.startsWith('video/mp4') ? 'mp4' : 'webm'
      const animal = details.picture?.alt ?? 'attempt'
      download(video, `roar-${animal}.${format}`)
      setNotice('Video downloaded.')
    } catch (problem) {
      if (!controller.signal.aborted) setError(message(problem))
    } finally {
      task.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <section className="share-card" id="attempt-share" aria-label="Share this attempt">
    <div className="share-actions">
      <button className="secondary" disabled={busy} onClick={() => void saveVideo()}><Film size={17} />{busy ? 'Making video...' : 'Download video'}</button>
      <button className="icon-button" title="Copy site link" aria-label="Copy site link" onClick={async () => {
        try { await navigator.clipboard.writeText(site); setError(''); setNotice('Site link copied.') }
        catch { setNotice(''); setError('Could not copy the link. You can download it instead.') }
      }}><Link2 size={17} /></button>
      <button className="icon-button" title="Download site link" aria-label="Download site link" onClick={() => {
        download(new Blob([`${site}\n`], { type: 'text/plain' }), 'roar-site-link.txt')
        setError('')
        setNotice('Site link downloaded.')
      }}><Download size={17} /></button>
    </div>
    {(notice || busy) && <p className="muted" role="status">{busy ? 'Rendering this attempt...' : notice}</p>}
    {error && <p className="muted" role="alert">{error}</p>}
  </section>
}