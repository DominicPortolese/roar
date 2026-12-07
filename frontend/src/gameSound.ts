type Cue = 'click' | 'round' | 'slide' | 'reveal' | 'finish'

let audio: AudioContext | undefined
let muted = false
const activeSounds = new Set<OscillatorNode>()

export function quietGameSounds() {
  for (const note of activeSounds) note.disconnect()
  activeSounds.clear()
}

export function muteGameSounds(value: boolean) {
  muted = value
  if (muted) quietGameSounds()
}

export function unlockGameSounds() {
  if (muted || !window.AudioContext) return
  try {
    audio ??= new AudioContext()
    if (audio.state !== 'running') void audio.resume().catch(() => undefined)
  } catch { return }
}

export function gameSound(cue: Cue, tier = 0) {
  const context = audio
  if (muted || !context || context.state !== 'running') return
  const notes = cue === 'click' ? [570] : cue === 'round' ? [392, 523, 659] : cue === 'slide' ? [415, 523]
    : cue === 'finish' ? [523, 659, 784] : tier >= 90 ? [523, 659, 784, 1047]
    : tier >= 80 ? [494, 659, 880] : tier >= 70 ? [440, 554, 659] : tier >= 60 ? [392, 523]
    : tier >= 50 ? [392, 440] : [392, 294]
  notes.forEach((frequency, index) => {
    const start = context.currentTime + index * 0.065
    const duration = cue === 'click' ? 0.045 : 0.135
    const note = context.createOscillator()
    const volume = context.createGain()
    note.type = 'sine'
    note.frequency.value = frequency
    volume.gain.setValueAtTime(0.001, start)
    volume.gain.exponentialRampToValueAtTime(cue === 'click' ? 0.06 : 0.12, start + 0.01)
    volume.gain.exponentialRampToValueAtTime(0.001, start + duration)
    note.connect(volume).connect(context.destination)
    activeSounds.add(note)
    note.onended = () => { activeSounds.delete(note); volume.disconnect() }
    note.start(start)
    note.stop(start + duration)
  })
}