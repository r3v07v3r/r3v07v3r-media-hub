// The scrub-bar preview frames' kept-open mpv (src/main/media-hub/
// scrubThumbnailer.ts), driven against a fake mpv that speaks the JSON IPC
// protocol on the pipe it is handed. The real-mpv numbers (~210 ms a frame
// with a process each, ~50 ms with this) were measured by hand; this pins
// the behaviour around them.
// Run with: npx tsx tests/scrubThumbnailer.test.ts

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import type { spawn } from 'node:child_process'

import { ScrubThumbnailer } from '../src/main/media-hub/scrubThumbnailer'

let pass = 0
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${(error as Error).message}`)
    process.exitCode = 1
  }
}

interface FakeMpv {
  spawns: number
  commands: string[]
  /** Seconds past which a seek lands on the cut-off instead (a refused read). */
  cutoff: number
  /** When true, seeks never settle. */
  hang: boolean
  spawnImpl: typeof spawn
  closeAll(): void
}

function fakeMpv(): FakeMpv {
  const servers: net.Server[] = []
  const fake: FakeMpv = {
    spawns: 0,
    commands: [],
    cutoff: Infinity,
    hang: false,
    closeAll: () => servers.forEach((server) => server.close()),
    spawnImpl: ((_exe: string, args: readonly string[]) => {
      fake.spawns++
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        kill: () => {
          child.exitCode = 0
          server.close()
          child.emit('exit', 0)
          return true
        }
      })
      const ipcPath = args.find((arg) => arg.startsWith('--input-ipc-server='))!.split('=')[1]
      let pos = 0
      const server = net.createServer((socket) => {
        let buffer = ''
        const send = (message: object): void => {
          if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`)
        }
        socket.on('error', () => {})
        socket.on('data', (chunk) => {
          buffer += chunk.toString()
          let newline: number
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const { command, request_id } = JSON.parse(buffer.slice(0, newline))
            buffer = buffer.slice(newline + 1)
            fake.commands.push(command[0])
            const ok = { request_id, error: 'success' }
            if (command[0] === 'loadfile') {
              send(ok)
              send({ event: 'playback-restart' })
            } else if (command[0] === 'seek') {
              send(ok)
              if (fake.hang) continue
              pos = Math.min(Number(command[1]), fake.cutoff)
              send({ event: 'playback-restart' })
            } else if (command[0] === 'get_property') {
              send({ ...ok, data: pos })
            } else if (command[0] === 'screenshot-to-file') {
              fs.writeFileSync(command[1], `frame@${pos}`)
              send(ok)
            }
          }
        })
      })
      servers.push(server)
      server.listen(ipcPath)
      return child
    }) as unknown as typeof spawn
  }
  return fake
}

const URL_A = 'https://media.example.com/film.mkv'
const URL_B = 'https://media.example.com/other.mkv'
const frameAt = (url: string | null): string =>
  url ? Buffer.from(url.split(',')[1], 'base64').toString() : 'null'

async function main(): Promise<void> {
  await check(
    'one process serves every frame of a title, each from the asked-for spot',
    async () => {
      const fake = fakeMpv()
      const thumbs = new ScrubThumbnailer('mpv', { spawnImpl: fake.spawnImpl })
      try {
        assert.equal(frameAt(await thumbs.capture(URL_A, 61)), 'frame@61')
        assert.equal(frameAt(await thumbs.capture(URL_A, 303.9)), 'frame@303')
        assert.equal(frameAt(await thumbs.capture(URL_A, 12)), 'frame@12')
        assert.equal(fake.spawns, 1)
        assert.equal(fake.commands.filter((c) => c === 'loadfile').length, 1)
      } finally {
        thumbs.dispose()
        fake.closeAll()
      }
    }
  )

  await check('the same spot again needs no seek', async () => {
    const fake = fakeMpv()
    const thumbs = new ScrubThumbnailer('mpv', { spawnImpl: fake.spawnImpl })
    try {
      await thumbs.capture(URL_A, 90)
      const seeks = fake.commands.filter((c) => c === 'seek').length
      assert.equal(frameAt(await thumbs.capture(URL_A, 90)), 'frame@90')
      assert.equal(fake.commands.filter((c) => c === 'seek').length, seeks)
    } finally {
      thumbs.dispose()
      fake.closeAll()
    }
  })

  await check(
    'a frame from somewhere else (a refused read reads as the end) is no preview',
    async () => {
      const fake = fakeMpv()
      fake.cutoff = 600
      const thumbs = new ScrubThumbnailer('mpv', { spawnImpl: fake.spawnImpl })
      try {
        assert.equal(await thumbs.capture(URL_A, 1000), null)
        assert.equal(frameAt(await thumbs.capture(URL_A, 120)), 'frame@120')
      } finally {
        thumbs.dispose()
        fake.closeAll()
      }
    }
  )

  await check('a new title opens a new process; dispose closes it', async () => {
    const fake = fakeMpv()
    const thumbs = new ScrubThumbnailer('mpv', { spawnImpl: fake.spawnImpl })
    try {
      await thumbs.capture(URL_A, 10)
      assert.equal(frameAt(await thumbs.capture(URL_B, 20)), 'frame@20')
      assert.equal(fake.spawns, 2)
      thumbs.dispose()
      assert.equal(frameAt(await thumbs.capture(URL_B, 30)), 'frame@30')
      assert.equal(fake.spawns, 3)
    } finally {
      thumbs.dispose()
      fake.closeAll()
    }
  })

  await check('a capture that never settles gives up and the next one starts afresh', async () => {
    const fake = fakeMpv()
    fake.hang = true
    const thumbs = new ScrubThumbnailer('mpv', { spawnImpl: fake.spawnImpl, timeoutMs: 200 })
    try {
      assert.equal(await thumbs.capture(URL_A, 50), null)
      fake.hang = false
      assert.equal(frameAt(await thumbs.capture(URL_A, 50)), 'frame@50')
      assert.equal(fake.spawns, 2)
    } finally {
      thumbs.dispose()
      fake.closeAll()
    }
  })

  await check('a URL the player would refuse never reaches mpv', async () => {
    const fake = fakeMpv()
    const thumbs = new ScrubThumbnailer('mpv', { spawnImpl: fake.spawnImpl })
    assert.equal(await thumbs.capture('file:///C:/Windows/win.ini', 10), null)
    assert.equal(await thumbs.capture('http://192.168.1.5/film.mkv', 10), null)
    assert.equal(fake.spawns, 0)
    fake.closeAll()
  })

  console.log(`\n${pass} passed`)
}

void main()
