// Scrub-bar preview frames from one mpv that stays open on the title.
//
// The old captureThumbnail started a whole mpv per frame: spawn, open the
// stream, probe it, seek, decode, encode, exit. Measured against a local
// HTTP copy of a 25-minute 1080p file that is ~210 ms a frame, nearly all
// of it the start and the probe. This keeps a single hidden mpv (no video
// window, no audio) with the file already open and paused, and answers each
// request with an exact seek and a screenshot: ~50 ms a frame on the same
// file, and the right frame (an exact seek, not the nearest keyframe).
//
// What it reads is still the stream cache's `?cached=1` URL, so it can never
// pull bytes the film has not already fetched. Its own read-ahead is turned
// off for the same reason: a paused mpv left to buffer would walk off the
// cached region and have every read refused.
//
// Callers serialise (playbackSession's thumbnailInFlight); nothing in here
// runs two requests at once.

import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { assertPlayableUrl } from './mpv'

interface MpvMessage {
  event?: string
  request_id?: number
  error?: string
  data?: unknown
}

export interface ScrubThumbnailerOptions {
  spawnImpl?: typeof spawn
  /** One request — load, seek and screenshot — past this is abandoned and
   *  the process restarted for the next one. */
  timeoutMs?: number
  /** Unused this long and the process is closed; the next hover reopens it. */
  idleMs?: number
}

export class ScrubThumbnailer {
  private child: ChildProcess | null = null
  private socket: net.Socket | null = null
  private url = ''
  private loaded = false
  /** Where the paused frame is now; asking for it again needs no seek. */
  private position = -1
  private buffer = ''
  private nextId = 0
  private readonly replies = new Map<number, (message: MpvMessage) => void>()
  private eventWaiter: ((message: MpvMessage) => void) | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly spawnImpl: typeof spawn
  private readonly timeoutMs: number
  private readonly idleMs: number

  constructor(
    private readonly mpvExecutable: string,
    { spawnImpl = spawn, timeoutMs = 4000, idleMs = 120_000 }: ScrubThumbnailerOptions = {}
  ) {
    this.spawnImpl = spawnImpl
    this.timeoutMs = timeoutMs
    this.idleMs = idleMs
  }

  /** A `data:image/jpeg;base64,...` frame at `seconds` of `url`, or null. */
  async capture(url: string, seconds: number): Promise<string | null> {
    if (!this.mpvExecutable || !Number.isFinite(seconds) || seconds < 0) return null
    try {
      assertPlayableUrl(url)
    } catch {
      return null
    }
    this.touch()
    let timer: ReturnType<typeof setTimeout> | null = null
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs)
    })
    try {
      const result = await Promise.race([this.captureInner(url, seconds), timedOut])
      if (result === 'timeout') {
        // Whatever it was waiting on may still arrive and confuse the next
        // request; a fresh process is cheaper than reasoning about that.
        this.dispose()
        return null
      }
      return result
    } catch {
      this.dispose()
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Closes the process. Safe to call at any time; the next capture reopens. */
  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.socket?.destroy()
    this.socket = null
    if (this.child && this.child.exitCode === null) this.child.kill()
    this.child = null
    this.url = ''
    this.loaded = false
    this.position = -1
    this.buffer = ''
    for (const reply of this.replies.values()) reply({ error: 'closed' })
    this.replies.clear()
    this.eventWaiter?.({ event: 'closed' })
    this.eventWaiter = null
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.dispose(), this.idleMs)
    this.idleTimer.unref?.()
  }

  private async captureInner(url: string, seconds: number): Promise<string | null> {
    if (!this.socket || this.url !== url) {
      this.dispose()
      this.touch()
      await this.start()
      this.url = url
    }
    if (!this.loaded) {
      const ready = this.waitForRestart()
      const reply = await this.command('loadfile', url)
      if (reply.error !== 'success') return null
      if ((await ready).event !== 'playback-restart') return null
      this.loaded = true
      this.position = 0
    }
    const at = Math.floor(seconds)
    if (at !== this.position) {
      this.position = -1
      const settled = this.waitForRestart()
      const seek = await this.command('seek', at, 'absolute+exact')
      if (seek.error !== 'success') return null
      if ((await settled).event !== 'playback-restart') return null
      // A read the cache refused part-way reads to mpv as the end of the
      // file: the seek still "settles", on the last frame it could decode,
      // which is somewhere else entirely. Measured: asking for 1000 s of a
      // file cut off at ~600 s came back with a frame. Only the frame that
      // was asked for is a preview.
      const landed = await this.command('get_property', 'time-pos')
      if (typeof landed.data !== 'number' || Math.abs(landed.data - at) > 1.5) return null
      this.position = at
    }

    const target = path.join(
      os.tmpdir(),
      `r3-thumb-${process.pid}-${crypto.randomBytes(6).toString('hex')}.jpg`
    )
    try {
      const shot = await this.command('screenshot-to-file', target, 'video')
      if (shot.error !== 'success') return null
      const bytes = await fsp.readFile(target)
      if (!bytes.length) return null
      return `data:image/jpeg;base64,${bytes.toString('base64')}`
    } finally {
      await fsp.rm(target, { force: true }).catch(() => {})
    }
  }

  private async start(): Promise<void> {
    const pipeName = `r3-media-hub-thumbs-${crypto.randomBytes(12).toString('hex')}`
    const ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\${pipeName}`
        : path.join(os.tmpdir(), `${pipeName}.sock`)
    const child = this.spawnImpl(
      this.mpvExecutable,
      [
        `--input-ipc-server=${ipcPath}`,
        // Same posture as every other mpv this app starts — see mpv.ts.
        '--no-config',
        '--load-scripts=no',
        '--ytdl=no',
        '--access-references=no',
        '--input-terminal=no',
        '--really-quiet',
        '--idle=yes',
        '--pause',
        '--vo=null',
        '--aid=no',
        '--sid=no',
        // Never read past what was asked for: see the header.
        '--cache=no',
        '--demuxer-readahead-secs=0',
        '--demuxer-max-bytes=8MiB',
        '--hr-seek=yes',
        '--vf=scale=160:-2',
        '--screenshot-format=jpg',
        '--screenshot-jpeg-quality=80'
      ],
      { windowsHide: true, stdio: 'ignore' }
    )
    this.child = child
    child.once('exit', () => {
      if (this.child === child) this.dispose()
    })
    child.once('error', () => {
      if (this.child === child) this.dispose()
    })
    this.socket = await this.connect(ipcPath, child)
  }

  private connect(ipcPath: string, child: ChildProcess): Promise<net.Socket> {
    const deadline = Date.now() + this.timeoutMs
    return new Promise((resolve, reject) => {
      const attempt = (): void => {
        if (this.child !== child) return reject(new Error('mpv exited'))
        const socket = net.connect({ path: ipcPath })
        socket.once('connect', () => {
          socket.removeAllListeners('error')
          socket.on('error', () => {
            if (this.socket === socket) this.dispose()
          })
          socket.on('close', () => {
            if (this.socket === socket) this.dispose()
          })
          socket.on('data', (chunk) => this.onData(chunk))
          resolve(socket)
        })
        socket.once('error', () => {
          socket.destroy()
          if (Date.now() > deadline) return reject(new Error('mpv IPC did not open'))
          setTimeout(attempt, 20)
        })
      }
      attempt()
    })
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      let message: MpvMessage
      try {
        message = JSON.parse(line) as MpvMessage
      } catch {
        continue
      }
      if (typeof message.request_id === 'number') {
        const reply = this.replies.get(message.request_id)
        if (reply) {
          this.replies.delete(message.request_id)
          reply(message)
        }
        continue
      }
      if (message.event === 'end-file' || message.event === 'idle') {
        // The cache refused a read, or the file ended: open it again next time.
        this.loaded = false
        this.position = -1
        this.eventWaiter?.(message)
        this.eventWaiter = null
      } else if (message.event === 'playback-restart') {
        this.eventWaiter?.(message)
        this.eventWaiter = null
      }
    }
  }

  /** The next playback-restart, or the end-file/idle/closed that means it
   *  will not come. */
  private waitForRestart(): Promise<MpvMessage> {
    return new Promise((resolve) => {
      this.eventWaiter = resolve
    })
  }

  private command(...args: unknown[]): Promise<MpvMessage> {
    const socket = this.socket
    if (!socket) return Promise.resolve({ error: 'closed' })
    const id = ++this.nextId
    return new Promise((resolve) => {
      this.replies.set(id, resolve)
      socket.write(`${JSON.stringify({ command: args, request_id: id })}\n`)
    })
  }
}
