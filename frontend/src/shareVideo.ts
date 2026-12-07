export type VideoDetails = {
  name: string
  label?: string
  picture?: { src: string; alt: string; credit: string; focusY: number }
  score?: string
  site: string
}

function drawFrame(context: CanvasRenderingContext2D, details: VideoDetails, image: HTMLImageElement | undefined, progress: number) {
  const width = context.canvas.width
  const photoHeight = 480
  context.fillStyle = '#242033'
  context.fillRect(0, 0, width, photoHeight)
  if (image) {
    const scale = Math.max(width / image.naturalWidth, photoHeight / image.naturalHeight)
    const cropWidth = width / scale
    const cropHeight = photoHeight / scale
    context.drawImage(image, (image.naturalWidth - cropWidth) / 2, (image.naturalHeight - cropHeight) * (details.picture?.focusY ?? 0.5),
      cropWidth, cropHeight, 0, 0, width, photoHeight)
  }
  context.fillStyle = '#242033'
  context.fillRect(26, 26, 146, 59)
  context.fillStyle = '#ffda64'
  context.font = 'bold 38px sans-serif'
  context.fillText('ROAR!', 39, 69)
  if (details.picture && image) {
    context.fillStyle = '#242033'
    context.fillRect(25, photoHeight - 40, width - 50, 27)
    context.fillStyle = '#fff'
    context.font = '16px sans-serif'
    context.fillText(`${details.picture.credit} / Unsplash`, 36, photoHeight - 21, width - 72)
  }
  context.fillStyle = '#ffda64'
  context.fillRect(0, photoHeight, width, context.canvas.height - photoHeight)
  context.fillStyle = '#242033'
  context.fillRect(0, photoHeight, width * progress, 7)
  context.font = 'bold 48px sans-serif'
  context.fillText(details.label ?? details.name, 30, 552, width - 60)
  const caption = [details.name !== details.label ? details.name : '', details.score].filter(Boolean).join('  /  ')
  context.font = 'bold 29px sans-serif'
  context.fillText(caption, 32, 598, width - 64)
  context.font = '20px sans-serif'
  context.fillText(details.site.replace(/^https?:\/\//, ''), 32, 680, width - 64)
}

export async function makeAttemptVideo(clip: Blob, details: VideoDetails, signal: AbortSignal): Promise<Blob> {
  const canvas = document.createElement('canvas')
  if (typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined' || !window.AudioContext) {
    throw new Error('Video downloads are not supported in this browser. Try Chrome or Edge.')
  }
  signal.throwIfAborted()
  canvas.width = canvas.height = 720
  const drawing = canvas.getContext('2d')
  if (!drawing) throw new Error('Could not prepare the video.')

  const audio = new AudioContext()
  const close = () => { if (audio.state !== 'closed') void audio.close().catch(() => undefined) }
  signal.addEventListener('abort', close, { once: true })
  let stream: MediaStream | undefined
  let frame: number | undefined
  let tail: number | undefined
  try {
    const image = details.picture ? new Image() : undefined
    if (image && details.picture) image.src = details.picture.src
    const [buffer] = await Promise.all([
      clip.arrayBuffer().then(bytes => audio.decodeAudioData(bytes)),
      audio.resume(), image?.decode(),
    ])
    signal.throwIfAborted()
    const destination = audio.createMediaStreamDestination()
    const source = audio.createBufferSource()
    source.buffer = buffer
    source.connect(destination)
    drawFrame(drawing, details, image, 0)
    stream = new MediaStream([...canvas.captureStream(24).getVideoTracks(), ...destination.stream.getAudioTracks()])
    const mimeType = ['video/mp4;codecs=avc1.42001f,mp4a.40.2', 'video/webm;codecs=vp8,opus', 'video/mp4', 'video/webm']
      .find(type => MediaRecorder.isTypeSupported(type))
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1_500_000 })
    const blobs: Blob[] = []
    const stop = () => { if (recorder.state !== 'inactive') recorder.stop() }
    signal.addEventListener('abort', stop, { once: true })
    try {
      return await new Promise<Blob>((resolve, reject) => {
        recorder.ondataavailable = event => { if (event.data.size) blobs.push(event.data) }
        recorder.onerror = () => reject(new Error('Could not encode this attempt. Try again.'))
        recorder.onstop = () => {
          const video = new Blob(blobs, { type: recorder.mimeType || blobs[0]?.type })
          if (signal.aborted) reject(signal.reason)
          else if (!video.size) reject(new Error('No video was created. Try again.'))
          else resolve(video)
        }
        recorder.start()
        const start = audio.currentTime + 0.12
        frame = window.setInterval(() => {
          drawFrame(drawing, details, image, Math.max(0, Math.min(1, (audio.currentTime - start) / buffer.duration)))
        }, 1000 / 24)
        source.onended = () => { tail = window.setTimeout(stop, 520) }
        source.start(start)
      })
    } finally {
      signal.removeEventListener('abort', stop)
    }
  } finally {
    signal.removeEventListener('abort', close)
    window.clearInterval(frame)
    window.clearTimeout(tail)
    stream?.getTracks().forEach(track => track.stop())
    close()
  }
}