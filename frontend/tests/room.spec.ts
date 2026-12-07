import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const origin = process.env.ROAR_BROWSER_ORIGIN ?? 'http://127.0.0.1:5173'
const channel = process.env.ROAR_BROWSER_CHANNEL
const baseline = process.env.ROAR_BROWSER_MODE === 'baseline'

test.use({
  channel,
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--mute-audio'] },
})

test('room creation shows progress and recovers from a connection failure', async ({ page }) => {
  const response = Promise.withResolvers<void>()
  await page.route('**/api/rooms', async route => {
    await response.promise
    await route.abort('failed')
  })
  try {
    await page.goto(origin)
    await page.getByLabel('Display name').fill('Testing')
    await page.getByRole('button', { name: 'Create room' }).click()
    await expect(page.getByRole('button', { name: 'Creating room...' })).toBeDisabled()
    await expect(page.getByRole('status')).toHaveText('Connecting to the game server...')
  } finally {
    response.resolve()
  }
  await expect(page.getByRole('alert')).toContainText('Could not reach the local game server.')
  await expect(page.getByRole('button', { name: 'Create room' })).toBeEnabled()
})

test('host and guest finish a round with isolated sessions', async ({ browser }, testInfo) => {
  test.skip(baseline, 'Requires the simulated API')
  const hostContext = await browser.newContext({ viewport: { width: 1200, height: 800 } })
  const guestContext = await browser.newContext({ viewport: { width: 375, height: 812 } })
  try {
    await hostContext.grantPermissions(['microphone'], { origin })
    await guestContext.grantPermissions([], { origin })
    const host = await hostContext.newPage()
    const guest = await guestContext.newPage()
    console.log(`Chromium ${browser.version()} (${channel ?? 'Playwright bundled browser'})`)

    await host.goto(origin)
    await expect.poll(() => host.locator('.mascot img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await host.screenshot({ path: testInfo.outputPath('desktop-entry.png') })
    await host.getByLabel('Display name').fill('Host')
    await host.getByRole('button', { name: 'Create room' }).click()
    await expect(host.getByRole('heading', { name: 'The lobby' })).toBeVisible()
    const code = await host.locator('.room-ticket strong').innerText()
    await host.reload()
    await expect(host.locator('.room-ticket strong')).toHaveText(code)

    await guest.goto(`${origin}/?room=${code}`)
    await expect(guest.getByLabel('Room code')).toHaveValue(code)
    await expect.poll(() => guest.locator('.mascot img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    expect(await guest.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true)
    await guest.screenshot({ path: testInfo.outputPath('mobile-entry.png') })
    await guest.getByLabel('Display name').fill('Guest')
    await guest.getByRole('button', { name: 'Join room' }).click()
    await expect(guest.getByText('Waiting for the host to start.')).toBeVisible()
    await expect(host.getByText('Guest', { exact: true })).toBeVisible()

    await host.getByRole('button', { name: 'Start game' }).click()
    await expect(guest.getByRole('heading', { name: 'Make some noise' })).toBeVisible()
    await guest.getByRole('button', { name: 'Play reference' }).click()
    await expect.poll(() => guest.locator('audio').evaluate(audio => audio.currentTime)).toBeGreaterThan(0)
    await host.getByRole('button', { name: 'Check microphone' }).click()
    await expect(host.getByText('Microphone ready. Nothing was recorded.')).toBeVisible()
    await guest.getByRole('button', { name: 'Check microphone' }).click()
    await expect(guest.getByText('Microphone access denied. You can still submit a fixture.')).toBeVisible()

    const widths = await guest.locator('body').evaluate(body => ({ scroll: body.scrollWidth, client: body.clientWidth }))
    expect(widths.scroll).toBeLessThanOrEqual(widths.client)
    await guest.screenshot({ path: testInfo.outputPath('mobile-round.png') })

    await host.getByRole('button', { name: 'Submit fixture' }).click()
    await expect(host.getByText('Fixture submitted')).toBeVisible()
    await expect(guest.getByRole('heading', { name: 'Leaderboard' })).toHaveCount(0)
    await guest.getByRole('button', { name: 'Fixture B' }).click()
    await guest.getByRole('button', { name: 'Submit fixture' }).click()
    for (const player of [host, guest]) {
      await expect(player.getByRole('heading', { name: 'Round results' })).toBeVisible()
      await expect(player.getByRole('complementary', { name: 'Leaderboard' })).toContainText('75')
      await expect(player.getByRole('complementary', { name: 'Leaderboard' })).toContainText('50')
    }

    await host.getByRole('button', { name: 'Next round' }).click()
    await expect(guest.getByText('ROUND 2 / 10')).toBeVisible()
    await host.getByRole('button', { name: 'Close round early' }).click()
    await expect(guest.getByText('No submission')).toHaveCount(2)
    await host.getByRole('button', { name: 'End room' }).click()
    await expect(guest.getByRole('alert')).toHaveText('Room not found or expired.')
  } finally {
    await hostContext.close()
    await guestContext.close()
  }
})

test('multiplayer showcase plays submissions in order and accepts tier votes', async ({ browser }, testInfo) => {
  test.skip(!baseline, 'Set ROAR_BROWSER_MODE=baseline and start the baseline API')
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, reducedMotion: 'reduce' })
  await context.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play
    let first = true
    HTMLMediaElement.prototype.play = function () {
      if (first && this.closest('.showcase')) {
        first = false
        return Promise.reject(new DOMException('Autoplay denied', 'NotAllowedError'))
      }
      return play.call(this)
    }
  })
  try {
    const host = await context.newPage()
    await host.goto(origin)
    const mute = host.getByRole('button', { name: 'Mute sound effects' })
    await mute.click()
    await expect(mute).toHaveAttribute('aria-pressed', 'true')
    await host.getByLabel('Display name').fill('Host')
    await host.getByRole('button', { name: 'Create room' }).click()
    const code = await host.locator('.room-ticket strong').innerText()
    const { playerToken } = await host.evaluate(() => JSON.parse(sessionStorage.getItem('roar.local.session') ?? '{}'))
    const base = `${origin}/api/rooms/${code}`
    const joined = await host.request.post(`${base}/join`, { data: { name: 'Guest submitted first' } })
    expect(joined.ok()).toBe(true)
    const guest = await joined.json()
    await host.getByRole('button', { name: 'Start game' }).click()
    await expect(host.getByRole('button', { name: 'Record attempt' })).toBeVisible()
    const reference = await host.request.get(`${base}/reference/1`, { headers: { 'X-Roar-Session': playerToken } })
    expect(reference.ok()).toBe(true)
    const fixture = await reference.body()
    for (const token of [guest.playerToken, playerToken]) {
      const submitted = await host.request.post(`${base}/capture/1`, {
        headers: { 'X-Roar-Session': token, 'Content-Type': 'audio/wav' }, data: fixture,
      })
      expect(submitted.status()).toBe(204)
    }
    const showcase = host.getByRole('region', { name: 'Round showcase' })
    await expect(showcase.getByRole('heading', { name: 'Guest submitted first' })).toBeVisible()
    await expect.poll(() => showcase.getByRole('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await expect(showcase.getByText('Ready to play')).toBeVisible()
    await expect(showcase.getByRole('button', { name: 'Perfect', exact: true })).toHaveCount(0)
    await expect(host.getByRole('heading', { name: 'Leaderboard' })).toHaveCount(0)
    await showcase.getByRole('button', { name: 'Play attempt' }).click()
    const ballot = showcase.getByRole('group', { name: "Rate Guest submitted first's attempt" })
    await expect(ballot.getByRole('button')).toHaveText(['Okay', 'Good', 'Great', 'Amazing', 'Perfect'], { timeout: 7000 })
    expect(await host.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true)
    await host.screenshot({ path: testInfo.outputPath('mobile-voting.png') })
    await ballot.getByRole('button', { name: 'Perfect', exact: true }).click()
    await expect(showcase.getByRole('heading', { name: 'Host', exact: true })).toBeVisible({ timeout: 4000 })
    await expect(showcase.getByText('Your attempt')).toBeVisible({ timeout: 7000 })
    await expect(showcase.getByRole('group', { name: /Rate .*attempt/ })).toHaveCount(0)
    const voted = await host.request.post(`${base}/vote-attempt`, {
      headers: { 'X-Roar-Session': guest.playerToken }, data: { round: 1, memberId: (await (await host.request.get(base, {
        headers: { 'X-Roar-Session': playerToken },
      })).json()).playerId, tier: 'good' },
    })
    expect(voted.status()).toBe(204)
    await expect(showcase.getByText('60 pts')).toBeVisible()
    await expect(showcase.getByText('Round #2')).toBeVisible()
    await showcase.getByRole('button', { name: 'Skip showcase' }).click()
    await expect(host.getByRole('heading', { name: 'Round results' })).toBeVisible()
    await expect(host.getByRole('heading', { name: 'Leaderboard' })).toBeVisible()
    await expect(host.locator('.round-results li').first()).toContainText('Perfect!!! 90')
    await host.getByRole('button', { name: 'End room' }).click()
    await expect(host.getByRole('heading', { name: 'Find your room' })).toBeVisible()
  } finally { await context.close() }
})

test('voice streams between room members only while their showcase is open', async ({ browser }) => {
  test.skip(!baseline, 'Requires the recording API')
  test.setTimeout(50_000)
  const contexts = await Promise.all([browser.newContext(), browser.newContext({ viewport: { width: 360, height: 800 } })])
  try {
    for (const context of contexts) {
      await context.grantPermissions(['microphone'], { origin })
      await context.addInitScript(() => {
        const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        const tracks: MediaStreamTrack[] = []
        Object.defineProperty(window, '__voiceTracks', { value: tracks })
        navigator.mediaDevices.getUserMedia = async constraints => {
          const stream = await getUserMedia(constraints)
          tracks.push(...stream.getAudioTracks())
          return stream
        }
      })
    }
    const [host, guest] = await Promise.all(contexts.map(context => context.newPage()))
    const peerCounts = new Map<typeof host, number>()
    for (const page of [host, guest]) page.on('response', async response => {
      if (response.ok() && /\/voice\/1$/.test(response.url())) {
        const snapshot = await response.json().catch(() => null)
        if (snapshot) peerCounts.set(page, snapshot.peers.length)
      }
    })
    await host.goto(origin)
    await host.getByLabel('Display name').fill('Voice Host')
    await host.getByRole('button', { name: 'Create room' }).click()
    const code = await host.locator('.room-ticket strong').innerText()
    await guest.goto(`${origin}/?room=${code}`)
    await guest.getByLabel('Display name').fill('Voice Guest')
    await guest.getByRole('button', { name: 'Join room' }).click()
    await expect(guest.getByText('Waiting for the host to start.')).toBeVisible()

    const microphone = (page: typeof host) => page.evaluate(() =>
      (window as Window & { __voiceTracks: MediaStreamTrack[] }).__voiceTracks.map(track => `${track.readyState}:${track.enabled}`))
    const voice = (page: typeof host) => page.getByRole('region', { name: 'Round voice chat' })
    await expect(voice(host)).toHaveCount(0)
    await host.getByRole('button', { name: 'Start game' }).click()
    const base = `${origin}/api/rooms/${code}`
    const sessions = await Promise.all([host, guest].map(async page => {
      await expect(page.getByRole('button', { name: 'Record attempt' })).toBeVisible()
      await expect(voice(page)).toHaveCount(0)
      const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem('roar.local.session') ?? '{}'))
      const headers = { 'X-Roar-Session': session.playerToken }
      return { page, headers }
    }))
    const fixture = await (await host.request.get(`${base}/reference/1`, { headers: sessions[0].headers })).body()
    for (const { page, headers } of sessions) {
      expect((await page.request.post(`${base}/capture/1`, { headers: { ...headers, 'Content-Type': 'audio/wav' }, data: fixture })).status()).toBe(204)
    }
    for (const page of [host, guest]) {
      await expect(voice(page).getByRole('button', { name: 'Join voice' })).toBeVisible()
      expect(await microphone(page)).toEqual([])
    }
    await Promise.all([host, guest].map(page => voice(page).getByRole('button', { name: 'Join voice' }).click()))
    for (const page of [host, guest]) {
      await expect.poll(() => peerCounts.get(page)).toBe(1)
      await expect(voice(page).getByRole('status')).toContainText('1 connected', { timeout: 20_000 })
      const audio = voice(page).locator('audio')
      await expect.poll(() => audio.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(0)
    }
    await voice(host).getByRole('button', { name: 'Mute microphone' }).click()
    expect(await microphone(host)).toEqual(['live:false'])
    await voice(host).getByRole('button', { name: 'Unmute microphone' }).click()
    expect(await microphone(host)).toEqual(['live:true'])
    await guest.getByRole('button', { name: 'Back to room' }).click()
    await expect(voice(guest)).toHaveCount(0)
    await expect.poll(() => microphone(guest)).toEqual(['ended:true'])
    await expect(voice(host).getByRole('status')).toContainText('Waiting for others')
    await guest.getByRole('button', { name: 'Review attempts' }).click()
    await expect(voice(guest).getByRole('button', { name: 'Join voice' })).toBeVisible()
    expect(await microphone(guest)).toEqual(['ended:true'])
    await host.getByRole('button', { name: 'Back to room' }).click()
    await expect.poll(() => microphone(host)).toEqual(['ended:true'])
    await host.getByRole('button', { name: 'End room' }).click()
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('solo collects every recording before scoring and exports the illustrated attempt', async ({ page, context }, testInfo) => {
  test.skip(!baseline, 'Requires the recording API')
  test.setTimeout(75_000)
  await context.grantPermissions(['microphone'], { origin })
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext()
      const destination = audio.createMediaStreamDestination()
      const tone = audio.createOscillator()
      const volume = audio.createGain()
      volume.gain.value = 0.15
      tone.connect(volume).connect(destination)
      tone.start()
      await audio.resume()
      const track = destination.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => { stop(); void audio.close() }
      return destination.stream
    }
  })
  const uploads: number[] = []
  await page.route('**/api/rooms/solo/score/*', async route => {
    uploads.push(Number(new URL(route.request().url()).pathname.split('/').at(-1)))
    const response = await route.fetch()
    if (uploads.length === 1 && response.ok()) await route.fulfill({ response, json: { points: 0 } })
    else await route.fulfill({ response })
  })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto(`${origin}/?room=ABC234#invite`)
  await page.getByRole('button', { name: 'Solo', exact: true }).click()
  await page.getByRole('button', { name: 'Start solo game' }).click()

  for (let attempt = 1; attempt <= 10; attempt++) {
    await expect(page.getByText(`PROMPT ${attempt} / 10`, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Play reference' })).toBeEnabled()
    expect(uploads).toHaveLength(0)
    await page.getByRole('button', { name: 'Record attempt' }).click()
    const stop = page.getByRole('button', { name: 'Stop recording' })
    await expect(stop).toBeVisible()
    await page.waitForTimeout(450)
    await stop.click()
    await expect(page.getByLabel('Preview your recording')).toBeVisible()
    await page.getByRole('button', { name: attempt < 10 ? 'Save and continue' : 'Finish and score' }).click()
  }

  const showcase = page.getByRole('region', { name: 'Solo showcase' })
  await expect(showcase).toBeVisible()
  await expect(page.getByRole('region', { name: 'Round voice chat' })).toHaveCount(0)
  expect(new Set(uploads).size).toBe(10)
  const reveal = showcase.getByText('What?', { exact: true })
  const play = showcase.getByRole('button', { name: 'Play attempt' })
  await expect(reveal.or(play)).toBeVisible()
  if (await play.isVisible()) await play.click()
  await expect(reveal).toBeVisible()
  await expect(showcase.locator('.showcase-score span')).toHaveCount(0)
  await showcase.getByRole('button', { name: 'Share', exact: true }).click()
  const share = showcase.getByRole('region', { name: 'Share this attempt' })
  await expect(share).toBeVisible()
  await expect.poll(() => showcase.getByRole('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  expect(await page.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('solo-share-mobile.png') })
  await page.setViewportSize({ width: 1280, height: 850 })
  await page.screenshot({ path: testInfo.outputPath('solo-share-desktop.png') })

  const [link] = await Promise.all([page.waitForEvent('download'), share.getByRole('button', { name: 'Download site link' }).click()])
  expect(link.suggestedFilename()).toBe('roar-site-link.txt')
  const linkPath = testInfo.outputPath(link.suggestedFilename())
  await link.saveAs(linkPath)
  expect(await readFile(linkPath, 'utf8')).toBe(`${origin}/\n`)

  const [video] = await Promise.all([page.waitForEvent('download'), share.getByRole('button', { name: 'Download video' }).click()])
  expect(video.suggestedFilename()).toMatch(/^roar-\w+\.(mp4|webm)$/)
  const videoPath = testInfo.outputPath(video.suggestedFilename())
  await video.saveAs(videoPath)
  const bytes = await readFile(videoPath)
  expect(bytes.length).toBeGreaterThan(10_000)
  const frame = await page.evaluate(async ({ data, type }) => {
    const media = document.createElement('video')
    const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type }))
    media.muted = true
    media.playsInline = true
    media.style.cssText = 'position:fixed;bottom:0;right:0;width:144px;z-index:10'
    document.body.append(media)
    try {
      media.src = url
      await media.play()
      await new Promise<void>((resolve, reject) => {
        media.onended = () => reject(new Error('No displayed video frame'))
        function displayed(_: number, metadata: VideoFrameCallbackMetadata) {
          if (metadata.mediaTime >= 0.15) resolve()
          else media.requestVideoFrameCallback(displayed)
        }
        media.requestVideoFrameCallback(displayed)
      })
      const canvas = document.createElement('canvas')
      canvas.width = media.videoWidth
      canvas.height = media.videoHeight
      const drawing = canvas.getContext('2d')!
      drawing.drawImage(media, 0, 0)
      const photo = drawing.getImageData(80, 100, 560, 330).data
      const colors = new Set<number>()
      for (let pixel = 0; pixel < photo.length; pixel += 52) {
        colors.add(photo[pixel] * 65536 + photo[pixel + 1] * 256 + photo[pixel + 2])
      }
      return { width: media.videoWidth, height: media.videoHeight, colors: colors.size }
    } finally {
      media.pause()
      media.remove()
      URL.revokeObjectURL(url)
    }
  }, { data: [...bytes], type: videoPath.endsWith('.mp4') ? 'video/mp4' : 'video/webm' })
  expect(frame).toMatchObject({ width: 720, height: 720 })
  expect(frame.colors).toBeGreaterThan(20)

  await expect(showcase.getByText('ATTEMPT 1 / 10')).toBeVisible()
  await showcase.getByRole('button', { name: 'Skip showcase' }).click()
  await expect(page.locator('.round-results li')).toHaveCount(10)
  await expect(page.locator('.round-results li').first().locator('strong')).toHaveText('What?')
})

test('Quick Play matches two browsers and starts only after both vote', async ({ browser }) => {
  const first = await browser.newContext({ viewport: { width: 360, height: 780 } })
  const second = await browser.newContext()
  try {
    const [voter, teammate] = await Promise.all([first.newPage(), second.newPage()])
    await Promise.all([voter.goto(origin), teammate.goto(origin)])
    for (const [page, name] of [[voter, 'Maple'], [teammate, 'River']] as const) {
      await page.getByRole('button', { name: 'Quick Play', exact: true }).click()
      await expect(page.getByLabel('Room code')).toHaveCount(0)
      await page.getByLabel('Display name').fill(name)
      await page.getByRole('button', { name: 'Find a lobby' }).click()
      await expect(page.getByRole('heading', { name: 'Quick Play lobby' })).toBeVisible()
    }
    await expect(voter.getByText('River', { exact: true })).toBeVisible()
    await voter.getByRole('button', { name: 'Vote to start' }).click()
    await expect(voter.getByRole('button', { name: 'Vote counted' })).toBeDisabled()
    await expect(teammate.getByRole('status', { name: 'Start votes' })).toHaveText('1 / 2')
    await expect(teammate.getByRole('heading', { name: 'Quick Play lobby' })).toBeVisible()
    expect(await voter.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true)
    await teammate.getByRole('button', { name: 'Vote to start' }).click()
    for (const page of [voter, teammate]) {
      await expect(page.getByRole('heading', { name: 'Make some noise' })).toBeVisible()
      await expect(page.getByText('ROUND 1 / 10')).toBeVisible()
      await page.getByRole('button', { name: 'Leave room' }).click()
      await expect(page.getByRole('heading', { name: 'Find your room' })).toBeVisible()
    }
  } finally {
    await first.close()
    await second.close()
  }
})