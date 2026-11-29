// Subtitle auto sync: lines a subtitle file up against the film's own audio.
//
// A subtitle downloaded for a different copy of a film is usually off by a
// fixed amount (a longer studio logo, a cut intro) and sometimes also runs at
// the wrong speed (a 25 fps European release against a 23.976 fps BluRay, or
// the other way round), which drifts four seconds every minute and a half.
// Nudging that by hand with a 0.25 s step is what this replaces.
//
// HOW. No speech recognition. A short stretch of the soundtrack around the
// playhead is turned into a per-10 ms "someone is probably talking" level
// (energy in the speech band, against this stretch's own quiet and loud
// levels), and the subtitle file's lines into "a line is on screen" spans.
// The shift (and speed) that puts the most lines over talking and the fewest
// over quiet wins. It works in any language and needs no model, and it is the
// same idea the free tools for this (ffsubsync, alass) are built on.
//
// mpv's own mapping is the model fitted here: a line timed `t` in the file is
// shown at `speed * t + delay` on the film's clock (dec_sub.c's
// pts_to_subtitle), so the result goes straight into `sub-speed` and
// `sub-delay`.
//
// Everything in this file is pure so it can be tested against real audio
// without a player; playerBridge.ts does the reading and the applying.

/** One timed line of a subtitle file, in seconds on the file's own clock. */
export interface SubtitleCue {
  start: number
  end: number
  text: string
}

/** Lines longer than this are not dialogue (a watermark, a credits block, a
 *  sign held for a whole scene) and would only reward lining up with music. */
const MAX_CUE_SECONDS = 12

/** A subtitle file's lines, from SRT, WebVTT or ASS/SSA text. Tolerant of
 *  what real downloads contain: one-digit fields (`00:00:3,00`), `.` for `,`,
 *  lines out of order, zero-length lines, styling tags, and trailing credits
 *  without a time at all. Lines that cannot be read are skipped, not fatal. */
export function parseSubtitleCues(text: string): SubtitleCue[] {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const cues = /^\s*\[Script Info\]/im.test(source) ? parseAss(source) : parseSrtOrVtt(source)
  return cues
    .filter((cue) => cue.end > cue.start && cue.end - cue.start <= MAX_CUE_SECONDS)
    .sort((a, b) => a.start - b.start)
}

const SRT_TIME = /(\d{1,2}:)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?/
const SRT_TIMING = new RegExp(`(${SRT_TIME.source})\\s*-->\\s*(${SRT_TIME.source})`)

function srtSeconds(value: string): number {
  const match = SRT_TIME.exec(value)
  if (!match) return NaN
  const hours = match[1] ? Number(match[1].slice(0, -1)) : 0
  const fraction = match[4] ? Number(match[4]) / 10 ** match[4].length : 0
  return hours * 3600 + Number(match[2]) * 60 + Number(match[3]) + fraction
}

function cleanLine(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseSrtOrVtt(source: string): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const timing = SRT_TIMING.exec(lines[i])
    if (!timing) continue
    const start = srtSeconds(timing[1])
    const end = srtSeconds(timing[6])
    const body: string[] = []
    while (i + 1 < lines.length && lines[i + 1].trim() !== '' && !SRT_TIMING.test(lines[i + 1])) {
      body.push(lines[++i])
    }
    const text = cleanLine(body.join(' '))
    if (Number.isFinite(start) && Number.isFinite(end) && text) cues.push({ start, end, text })
  }
  return cues
}

function assSeconds(value: string): number {
  const match = /^\s*(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\s*$/.exec(value)
  if (!match) return NaN
  const fraction = match[4] ? Number(match[4]) / 10 ** match[4].length : 0
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + fraction
}

function parseAss(source: string): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  // The Events section names its own column order; the usual one is the
  // fallback for files that leave the Format line out.
  let format = [
    'layer',
    'start',
    'end',
    'style',
    'name',
    'marginl',
    'marginr',
    'marginv',
    'effect',
    'text'
  ]
  let inEvents = false
  for (const line of source.split('\n')) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line)
    if (section) {
      inEvents = section[1].trim().toLowerCase() === 'events'
      continue
    }
    if (!inEvents) continue
    const formatLine = /^\s*Format\s*:(.*)$/i.exec(line)
    if (formatLine) {
      format = formatLine[1].split(',').map((field) => field.trim().toLowerCase())
      continue
    }
    const dialogue = /^\s*Dialogue\s*:(.*)$/i.exec(line)
    if (!dialogue) continue
    // Text is last and may itself contain commas.
    const fields = dialogue[1].split(',')
    const textIndex = format.indexOf('text')
    if (textIndex < 0 || fields.length < format.length) continue
    const value = (name: string): string => fields[format.indexOf(name)] ?? ''
    const start = assSeconds(value('start'))
    const end = assSeconds(value('end'))
    const text = cleanLine(fields.slice(textIndex).join(','))
    if (Number.isFinite(start) && Number.isFinite(end) && text) cues.push({ start, end, text })
  }
  return cues
}

/** Frame length of the speech level, in seconds. Also the precision of the
 *  answer — finer than anybody can see a subtitle being early. */
export const SPEECH_FRAME_SECONDS = 0.01
/** The first pass of the search; see alignSubtitles. */
const COARSE_STEP_SECONDS = 0.05

/**
 * A 0–1 "someone is talking" level per 10 ms frame of mono 16-bit audio.
 *
 * Speech band only (a 300 Hz high-pass and a 3 kHz low-pass, two biquads
 * each), because rumble and explosions carry most of a film's energy and
 * are not dialogue. The level is relative to this stretch of audio — its own
 * quiet floor and loud ceiling — since a film's loudness changes scene to
 * scene and an absolute threshold would call a whole action scene "talking".
 */
export function speechLevels(samples: Int16Array, sampleRate: number): Float32Array {
  const frameLength = Math.max(1, Math.round(sampleRate * SPEECH_FRAME_SECONDS))
  const frames = Math.floor(samples.length / frameLength)
  const signal = new Float32Array(frames * frameLength)
  for (let i = 0; i < signal.length; i++) signal[i] = samples[i] / 32768
  // The low-pass stops short of Nyquist: at 8 kHz sampling 3 kHz is close
  // to it, and the cookbook formula is still exact there.
  const lowPass = Math.min(3000, sampleRate * 0.45)
  biquadInPlace(signal, 'highpass', 300, sampleRate)
  biquadInPlace(signal, 'highpass', 300, sampleRate)
  biquadInPlace(signal, 'lowpass', lowPass, sampleRate)
  biquadInPlace(signal, 'lowpass', lowPass, sampleRate)
  const energy = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0
    for (let i = frame * frameLength, end = i + frameLength; i < end; i++)
      sum += signal[i] * signal[i]
    energy[frame] = 10 * Math.log10(sum / frameLength + 1e-10)
  }
  // Loudness alone is the wrong signal: in a film the loudest stretches are
  // the score and the action, which carry no subtitles at all. What speech
  // has and they mostly lack is syllables — the speech-band level rising and
  // falling by 15–30 dB several times a second, where music and effects hold
  // a level or move slowly. So the level is the rise-and-fall within ~300 ms
  // around each frame. Measured on a real film's centre channel against its
  // own timed lines: talking reads 18–30 dB here, score and room tone 5–15.
  const modulation = localRange(movingAverage(energy, 1), 15)
  const smoothed = movingAverage(modulation, 5)
  const sorted = Float32Array.from(smoothed).sort()
  const floor = sorted[Math.floor(sorted.length * 0.2)] ?? 0
  const ceiling = sorted[Math.floor(sorted.length * 0.95)] ?? 0
  const span = Math.max(ceiling - floor, 1)
  const levels = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    levels[i] = Math.min(1, Math.max(0, (smoothed[i] - floor) / span))
  }
  return levels
}

/** max − min of `values` within `radius` frames either side of each frame. */
function localRange(values: Float32Array, radius: number): Float32Array {
  const out = new Float32Array(values.length)
  for (let i = 0; i < values.length; i++) {
    let high = -Infinity
    let low = Infinity
    const end = Math.min(values.length - 1, i + radius)
    for (let j = Math.max(0, i - radius); j <= end; j++) {
      if (values[j] > high) high = values[j]
      if (values[j] < low) low = values[j]
    }
    out[i] = high - low
  }
  return out
}

function movingAverage(values: Float32Array, radius: number): Float32Array {
  const out = new Float32Array(values.length)
  let sum = 0
  let count = 0
  for (let i = 0; i < values.length + radius; i++) {
    if (i < values.length) {
      sum += values[i]
      count++
    }
    if (i - 2 * radius - 1 >= 0) {
      sum -= values[i - 2 * radius - 1]
      count--
    }
    const centre = i - radius
    if (centre >= 0 && centre < values.length) out[centre] = sum / count
  }
  return out
}

/** RBJ cookbook biquad, Q = 1/√2, run over the whole signal in place — one
 *  tight loop per filter rather than a closure per sample, which measured
 *  several times faster on three minutes of audio. */
function biquadInPlace(
  signal: Float32Array,
  kind: 'highpass' | 'lowpass',
  frequency: number,
  sampleRate: number
): void {
  const w0 = (2 * Math.PI * frequency) / sampleRate
  const cos = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2
  const a0 = 1 + alpha
  const b0 = (kind === 'lowpass' ? (1 - cos) / 2 : (1 + cos) / 2) / a0
  const b1 = (kind === 'lowpass' ? 1 - cos : -(1 + cos)) / a0
  const b2 = b0
  const a1 = (-2 * cos) / a0
  const a2 = (1 - alpha) / a0
  let x1 = 0
  let x2 = 0
  let y1 = 0
  let y2 = 0
  for (let i = 0; i < signal.length; i++) {
    const x = signal[i]
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    x2 = x1
    x1 = x
    y2 = y1
    y1 = y
    signal[i] = y
  }
}

/**
 * The speeds tried besides 1. These are the frame-rate mix-ups that actually
 * happen between releases (PAL speed-up, 24 vs 23.976); mpv maps a line at
 * `t` to `speed * t`, so a file made for a 25 fps copy and played against a
 * 23.976 one needs its times stretched by 25 / 23.976.
 */
export const SUBTITLE_SPEED_CANDIDATES: readonly number[] = [
  1,
  25 / 23.976,
  23.976 / 25,
  25 / 24,
  24 / 25,
  24 / 23.976,
  23.976 / 24
]

export interface SubtitleAlignOptions {
  /** Film time of the first speech frame, in seconds. */
  windowStart: number
  /** How far either way a shift is looked for, in seconds. */
  maxShift?: number
  speeds?: readonly number[]
}

export interface SubtitleAlignment {
  /** mpv `sub-delay`: seconds added after the speed is applied. */
  delay: number
  /** mpv `sub-speed`. 1 unless a frame-rate mismatch was clearly better. */
  speed: number
  /** Lines that land inside the stretch of audio that was listened to. */
  linesHeard: number
  /** Average talking level under the lines minus between them, at this
   *  fit. Below SUBTITLE_SYNC_MIN_CONTRAST the lines are not over talking. */
  contrast: number
  /** How far the winning shift stands out from every other one: the gap to
   *  the best shift more than a second away, over the spread of all scores.
   *  Below SUBTITLE_SYNC_MIN_CONFIDENCE the answer is a guess (see
   *  isTrustworthyAlignment). */
  confidence: number
}

/** Fewer lines than this in the stretch and there is nothing to line up. */
export const SUBTITLE_SYNC_MIN_LINES = 10
/** Measured on a whole film in three-minute stretches against a subtitle
 *  known to be 4 s out: every stretch with this or more was right to within
 *  0.3 s, and the wrong answers (a shorter, quieter stretch) all scored
 *  under 0.2. A sparse stretch can be right and still score low; it is
 *  reported as "not enough talking here" rather than guessed at. */
export const SUBTITLE_SYNC_MIN_CONFIDENCE = 0.3
/** Right fits on that film put 0.23–0.47 more talking under the lines than
 *  between them; a stretch of nothing but music, where the confidence alone
 *  can still single out a shift, put 0.08. */
export const SUBTITLE_SYNC_MIN_CONTRAST = 0.15

/** Whether an alignment is good enough to apply rather than a guess. */
export function isTrustworthyAlignment(alignment: SubtitleAlignment | null): boolean {
  return (
    alignment !== null &&
    alignment.confidence >= SUBTITLE_SYNC_MIN_CONFIDENCE &&
    alignment.contrast >= SUBTITLE_SYNC_MIN_CONTRAST
  )
}
/** A speed other than 1 has to beat the best plain shift by this much:
 *  over a minute and a half a wrong speed still half-fits, and a false
 *  speed is far worse than a slightly-off shift. */
const SPEED_MARGIN = 0.08
/** Scores this close (as a share of the best) count as a tie between speeds. */
const SPEED_TIE = 0.03

/**
 * The speed and delay that best line `cues` up with `levels`. Returns null
 * when too few lines fall in the stretch to say anything.
 *
 * Score for a candidate is Σ over lines of (talking level − the stretch's
 * average level) across the frames the line would cover, so a line over
 * talking adds, a line over quiet takes away, and a line moved out of the
 * stretch counts for nothing. Prefix sums make each line O(1), so trying
 * every 10 ms shift across ±90 s at seven speeds is a few million additions.
 */
export function alignSubtitles(
  levels: Float32Array,
  cues: readonly SubtitleCue[],
  { windowStart, maxShift = 90, speeds = SUBTITLE_SPEED_CANDIDATES }: SubtitleAlignOptions
): SubtitleAlignment | null {
  const frames = levels.length
  if (frames === 0 || cues.length === 0) return null
  let mean = 0
  for (const level of levels) mean += level
  mean /= frames
  const prefix = new Float64Array(frames + 1)
  for (let i = 0; i < frames; i++) prefix[i + 1] = prefix[i] + levels[i] - mean
  const windowEnd = windowStart + frames * SPEECH_FRAME_SECONDS

  const toFrame = (seconds: number): number =>
    Math.min(frames, Math.max(0, Math.round((seconds - windowStart) / SPEECH_FRAME_SECONDS)))

  let plain: (SubtitleAlignment & { score: number }) | null = null
  const others: Array<SubtitleAlignment & { score: number }> = []
  for (const speed of speeds) {
    // The delay is searched around zero at every speed, not around "no
    // shift at the playhead": a frame-rate mix-up stretches the file from
    // its first line, so what is left after the right speed is the fixed
    // part (a longer logo, a cut intro), which is small. Centring on the
    // playhead instead put the right answer past the edge of the search
    // half an hour into a film.
    const lowDelay = -maxShift
    const highDelay = maxShift
    const inReach = cues.filter(
      (cue) =>
        speed * cue.end + highDelay >= windowStart && speed * cue.start + lowDelay <= windowEnd
    )
    if (inReach.length < SUBTITLE_SYNC_MIN_LINES) continue
    const scoreAt = (delay: number): number => {
      let score = 0
      for (const cue of inReach) {
        const from = toFrame(speed * cue.start + delay)
        const to = toFrame(speed * cue.end + delay)
        if (to > from) score += prefix[to] - prefix[from]
      }
      return score
    }
    // Coarse to fine: every 50 ms across the whole range, then every 10 ms
    // around the best of those. A line is a second or more long, so the
    // score cannot hide a peak between two 50 ms steps.
    const steps = Math.round((2 * maxShift) / COARSE_STEP_SECONDS)
    const scores = new Float64Array(steps + 1)
    for (let step = 0; step <= steps; step++)
      scores[step] = scoreAt(lowDelay + step * COARSE_STEP_SECONDS)
    let top = 0
    for (let step = 1; step <= steps; step++) if (scores[step] > scores[top]) top = step
    const coarse = lowDelay + top * COARSE_STEP_SECONDS
    let delay = coarse
    let score = scores[top]
    for (
      let fine = -COARSE_STEP_SECONDS;
      fine <= COARSE_STEP_SECONDS + 1e-9;
      fine += SPEECH_FRAME_SECONDS
    ) {
      const candidateScore = scoreAt(coarse + fine)
      if (candidateScore > score) {
        score = candidateScore
        delay = coarse + fine
      }
    }
    const linesHeard = inReach.filter((cue) => {
      const at = speed * cue.start + delay
      return at >= windowStart && at <= windowEnd
    }).length
    if (linesHeard < SUBTITLE_SYNC_MIN_LINES) continue
    const confidence = peakConfidence(scores, top, Math.round(1 / COARSE_STEP_SECONDS))
    // How much more talking there is under the lines than between them, at
    // this fit, on the 0-1 level scale.
    const covered = new Uint8Array(frames)
    for (const cue of inReach) {
      covered.fill(1, toFrame(speed * cue.start + delay), toFrame(speed * cue.end + delay))
    }
    let inside = 0
    let insideCount = 0
    let outside = 0
    for (let i = 0; i < frames; i++) {
      if (covered[i]) {
        inside += levels[i]
        insideCount++
      } else outside += levels[i]
    }
    const contrast =
      insideCount > 0 && insideCount < frames
        ? inside / insideCount - outside / (frames - insideCount)
        : 0
    const candidate = { delay, speed, linesHeard, confidence, contrast, score }
    if (speed === 1) plain = candidate
    else others.push(candidate)
  }
  // 25/23.976 and 25/24 differ by 0.1%, so over three minutes both fit
  // almost equally and either is right where the person is watching; only
  // a second listen much later could tell them apart. Within a whisker of
  // the best, the speed earlier in SUBTITLE_SPEED_CANDIDATES (the commoner
  // mix-up) is taken.
  const topScore = Math.max(...others.map((candidate) => candidate.score))
  const other =
    others.find((candidate) => candidate.score >= topScore - Math.abs(topScore) * SPEED_TIE) ?? null
  const best = !plain
    ? other
    : other && other.score > plain.score + Math.abs(plain.score) * SPEED_MARGIN
      ? other
      : plain
  if (!best) return null
  return {
    delay: best.delay,
    speed: best.speed,
    linesHeard: best.linesHeard,
    confidence: best.confidence,
    contrast: best.contrast
  }
}

/** (peak − best score more than `exclusion` steps away) / standard deviation. */
function peakConfidence(scores: Float64Array, top: number, exclusion: number): number {
  let sum = 0
  let sumSquares = 0
  let runnerUp = -Infinity
  for (let i = 0; i < scores.length; i++) {
    sum += scores[i]
    sumSquares += scores[i] * scores[i]
    if (Math.abs(i - top) > exclusion && scores[i] > runnerUp) runnerUp = scores[i]
  }
  const mean = sum / scores.length
  const deviation = Math.sqrt(Math.max(sumSquares / scores.length - mean * mean, 1e-12))
  if (!Number.isFinite(runnerUp)) return 0
  return (scores[top] - runnerUp) / deviation
}

/** The lines whose shown time (after `speed` and `delay`) falls within
 *  `before` seconds before and `after` seconds after `at` — the choices for
 *  "Sync to a line", nearest the playhead first in time order. */
export function cuesNear(
  cues: readonly SubtitleCue[],
  at: number,
  {
    speed = 1,
    delay = 0,
    before = 60,
    after = 20
  }: { speed?: number; delay?: number; before?: number; after?: number } = {}
): SubtitleCue[] {
  return cues.filter((cue) => {
    const shown = speed * cue.start + delay
    return shown >= at - before && shown <= at + after
  })
}
