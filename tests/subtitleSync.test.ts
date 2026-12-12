// Subtitle auto sync: reading real-world subtitle files, and lining a file
// up against audio.
//
// The parser is pinned against what downloads actually contain — the cases
// below are lifted from subtitle files fetched for one film in this app (an
// hour-field-less timestamp with one-digit seconds, lines out of order,
// zero-length lines, font tags, a credit line with no time at all).
//
// The alignment is tested on synthetic audio with a known answer: bursts of
// band-limited noise pulsed at syllable rate where the "dialogue" is, a loud
// steady tone where the score is, and quiet elsewhere. The real-film tuning
// (three-minute stretches of a 5.1 film's centre channel against a file 4 s
// out) is recorded in subtitleSync.ts; this pins the behaviour it bought:
// the shift is found, a frame-rate mix-up is found, loud music does not
// attract lines, and a stretch with no talking is not guessed at.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'

import {
  alignSubtitles,
  cuesNear,
  isTrustworthyAlignment,
  parseSubtitleCues,
  speechLevels,
  type SubtitleCue
} from '../src/main/media-hub/subtitleSync'
import { captureAudioWindow } from '../src/main/media-hub/mpv'

// --- Parsing ----------------------------------------------------------------

{
  const srt = [
    '\uFEFF1',
    '00:00:3,00 --> 00:00:09,00',
    '<font face="daniel" color="#c0c0c0" size=13>.: Voytek</font> collection',
    '',
    '2',
    '00:00:14,984 --> 00:00:17,053',
    'HANK: Stark!',
    '',
    '43',
    '00:00:28,000 --> 00:00:31,000',
    'I mean, what if I come in on',
    'the left side, right...',
    '',
    '42',
    '00:00:31,000 --> 00:00:31,000',
    'Nah.',
    '',
    '44',
    '00:00:20.5 --> 00:00:22.25',
    'Dot for comma.',
    '',
    '1483',
    '01:44:21,006 --> 01:44:22,506',
    'He said yes.',
    '',
    'resync by someone',
    ''
  ].join('\r\n')
  const cues = parseSubtitleCues(srt)
  assert.deepEqual(
    cues.map((cue) => [cue.start, cue.end]),
    [
      [3, 9],
      [14.984, 17.053],
      [20.5, 22.25],
      [28, 31],
      [6261.006, 6262.506]
    ],
    'one-digit fields, dot separators and out-of-order lines are read and sorted; a zero-length line is dropped'
  )
  assert.equal(cues[0].text, '.: Voytek collection', 'styling tags are stripped')
  assert.equal(cues[3].text, 'I mean, what if I come in on the left side, right...')
}

{
  const vtt =
    'WEBVTT\n\n00:01.000 --> 00:03.500 align:start\nShort form\n\n01:00:00.000 --> 01:00:02.000\nLong form\n'
  assert.deepEqual(
    parseSubtitleCues(vtt).map((cue) => [cue.start, cue.end, cue.text]),
    [
      [1, 3.5, 'Short form'],
      [3600, 3602, 'Long form']
    ],
    'WebVTT, with and without the hour field and cue settings'
  )
}

{
  const ass = [
    '[Script Info]',
    'Title: test',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname',
    'Style: Default,Arial',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:05.10,0:00:07.00,Default,,0,0,0,,{\\i1}Hello,{\\i0} there\\Nfriend',
    'Comment: 0,0:00:08.00,0:00:09.00,Default,,0,0,0,,not shown',
    'Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,First'
  ].join('\n')
  assert.deepEqual(
    parseSubtitleCues(ass).map((cue) => [cue.start, cue.end, cue.text]),
    [
      [1, 2.5, 'First'],
      [5.1, 7, 'Hello, there friend']
    ],
    'ASS: override tags and \\N line breaks cleaned, commas in the text kept, comments skipped'
  )
}

{
  const long = '1\n00:00:01,000 --> 00:00:30,000\nA sign held for a whole scene\n'
  assert.deepEqual(
    parseSubtitleCues(long),
    [],
    'a line longer than any spoken line is not dialogue'
  )
  assert.deepEqual(parseSubtitleCues('not a subtitle file at all'), [])
}

// --- Alignment on synthetic audio ---------------------------------------------

const RATE = 16000

/** Deterministic noise, so a failure reproduces. */
function noise(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 31 - 1
  }
}

/** Dialogue lines on the film's clock, 1–3 s long with 0.5–4 s gaps. */
function dialogue(from: number, to: number, seed: number): SubtitleCue[] {
  const random = noise(seed)
  const cues: SubtitleCue[] = []
  let at = from
  while (at < to) {
    const length = 1 + (random() + 1)
    cues.push({ start: at, end: at + length, text: `line ${cues.length}` })
    at += length + 0.5 + (random() + 1) * 1.75
  }
  return cues
}

/** Audio for `[start, start + seconds)`: syllable-pulsed noise during the
 *  lines, a loud steady chord during `music`, faint room tone otherwise. */
function filmAudio(
  start: number,
  seconds: number,
  lines: readonly SubtitleCue[],
  music: ReadonlyArray<[number, number]> = []
): Int16Array {
  const random = noise(7)
  const samples = new Int16Array(Math.round(seconds * RATE))
  let line = 0
  for (let i = 0; i < samples.length; i++) {
    const t = start + i / RATE
    while (line < lines.length && lines[line].end < t) line++
    let value = random() * 0.002
    if (line < lines.length && lines[line].start <= t) {
      const syllable = Math.sin(2 * Math.PI * 4.5 * t) ** 2
      value += random() * 0.25 * syllable
    }
    if (music.some(([from, to]) => t >= from && t < to)) {
      value +=
        0.3 * Math.sin(2 * Math.PI * 440 * t) +
        0.2 * Math.sin(2 * Math.PI * 660 * t) +
        0.15 * Math.sin(2 * Math.PI * 1100 * t)
    }
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)))
  }
  return samples
}

const spoken = dialogue(0, 400, 42)
const windowStart = 100
const windowSeconds = 180

{
  // The file is 3.2 s early: every line in it is timed 3.2 s before it is
  // said. Music fills a talk-free stretch, louder than any of the talking.
  const quiet = spoken.filter((cue) => cue.start < 180 || cue.start > 200)
  const audio = filmAudio(windowStart, windowSeconds, quiet, [[180, 200]])
  const fileQuiet = quiet.map((cue) => ({ ...cue, start: cue.start - 3.2, end: cue.end - 3.2 }))
  const result = alignSubtitles(speechLevels(audio, RATE), fileQuiet, { windowStart })
  assert.ok(result, 'an answer')
  assert.equal(result.speed, 1)
  assert.ok(Math.abs(result.delay - 3.2) <= 0.1, `delay ${result.delay} should be 3.2`)
  assert.ok(isTrustworthyAlignment(result), `trusted: ${JSON.stringify(result)}`)
  assert.ok(result.linesHeard > 20)
}

{
  // Made for a 25 fps copy: the file's clock runs 25/23.976 fast, plus a
  // 2 s longer intro on this copy.
  const speed = 25 / 23.976
  const file = spoken.map((cue) => ({
    ...cue,
    start: (cue.start - 2) / speed,
    end: (cue.end - 2) / speed
  }))
  const audio = filmAudio(windowStart, windowSeconds, spoken)
  const result = alignSubtitles(speechLevels(audio, RATE), file, { windowStart })
  assert.ok(result, 'an answer')
  assert.ok(Math.abs(result.speed - speed) < 1e-6, `speed ${result.speed} should be ${speed}`)
  assert.ok(Math.abs(result.delay - 2) <= 0.1, `delay ${result.delay} should be 2`)
  assert.ok(isTrustworthyAlignment(result))
}

{
  // A stretch with music and no talking at all: whatever the best score
  // is, it must not stand out enough to be applied.
  const audio = filmAudio(
    windowStart,
    windowSeconds,
    [],
    [
      [100, 160],
      [190, 260]
    ]
  )
  const result = alignSubtitles(speechLevels(audio, RATE), spoken, { windowStart })
  assert.ok(
    !isTrustworthyAlignment(result),
    `no talking should not produce a confident answer (got ${JSON.stringify(result)})`
  )
}

{
  assert.equal(
    alignSubtitles(new Float32Array(100), [{ start: 0, end: 1, text: 'x' }], { windowStart: 0 }),
    null,
    'too few lines in reach: no answer'
  )
}

{
  const lines = [
    { start: 10, end: 11, text: 'a' },
    { start: 50, end: 51, text: 'b' },
    { start: 95, end: 96, text: 'c' }
  ]
  assert.deepEqual(
    cuesNear(lines, 60, { delay: 5, before: 10, after: 40 }).map((cue) => cue.text),
    ['b', 'c'],
    'lines are picked by when they are shown, after the timing'
  )
}

// --- The hidden mpv ---------------------------------------------------------

async function hiddenMpv(): Promise<void> {
  const calls: string[][] = []
  const fakeSpawn = ((_command: string, args: string[]) => {
    calls.push(args)
    const target = args.find((arg) => arg.startsWith('--o='))!.slice(4)
    const child = new EventEmitter() as EventEmitter & { kill: () => void }
    child.kill = () => {}
    const pcm = Buffer.alloc(8)
    pcm.writeInt16LE(1000, 0)
    pcm.writeInt16LE(-1000, 2)
    fs.writeFileSync(target, pcm)
    setImmediate(() => child.emit('exit', 0))
    return child
  }) as unknown as typeof import('node:child_process').spawn

  const url = 'https://media.example.com/film.mkv'
  const surround = await captureAudioWindow('mpv', url, {
    start: 12.5,
    length: 180,
    audioTrackId: 2,
    centreOnly: true,
    spawnImpl: fakeSpawn
  })
  assert.deepEqual(Array.from(surround ?? []), [1000, -1000, 0, 0], 'reads the PCM back')
  assert.ok(calls[0].includes('--aid=2'))
  assert.ok(calls[0].includes('--start=12.50'))
  assert.ok(calls[0].includes('--af=lavfi=[pan=mono|c0=FC]'), 'centre channel for surround')
  assert.equal(calls[0].at(-1), url, 'the URL is the last, separate argument')

  await captureAudioWindow('mpv', url, {
    start: 0,
    length: 60,
    audioTrackId: 1,
    centreOnly: false,
    spawnImpl: fakeSpawn
  })
  assert.ok(!calls[1].some((arg) => arg.startsWith('--af=')), 'no channel filter for stereo')

  assert.equal(
    await captureAudioWindow('mpv', 'http://192.168.1.5/film.mkv', {
      start: 0,
      length: 60,
      audioTrackId: 1,
      centreOnly: false,
      spawnImpl: fakeSpawn
    }),
    null,
    'a URL the player would refuse is refused here too'
  )
  assert.equal(
    await captureAudioWindow('mpv', url, {
      start: 0,
      length: 60,
      audioTrackId: 0,
      centreOnly: false,
      spawnImpl: fakeSpawn
    }),
    null,
    'mpv track ids start at 1'
  )
  assert.equal(calls.length, 2, 'refused inputs never spawn')
}

void hiddenMpv().then(() => console.log('subtitleSync tests passed'))
