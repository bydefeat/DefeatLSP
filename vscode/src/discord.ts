/**
 * Discord Rich Presence over Discord's local IPC socket, without a dependency: frames of a little-endian
 * int32 opcode, an int32 length and a JSON payload. Op 0 is the handshake, op 1 a command or event, op 2
 * close, op 3/4 ping/pong. Nothing here throws: every failure is logged and the presence is dropped.
 */
import { connect, type Socket } from "node:net"
import { join } from "node:path"

export const OP = { handshake: 0, frame: 1, close: 2, ping: 3, pong: 4 } as const

export function encode(op: number, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const head = Buffer.alloc(8)
  head.writeInt32LE(op, 0)
  head.writeInt32LE(json.length, 4)
  return Buffer.concat([head, json])
}

/** The whole frames at the start of buf, and what is left of it (a frame not fully received yet). */
export function decode(buf: Buffer): { frames: { op: number; data: any }[]; rest: Buffer } {
  const frames: { op: number; data: any }[] = []
  let at = 0
  while (buf.length - at >= 8) {
    const op = buf.readInt32LE(at)
    const length = buf.readInt32LE(at + 4)
    if (buf.length - at - 8 < length) break
    const body = buf.subarray(at + 8, at + 8 + length).toString("utf8")
    let data: any
    try {
      data = JSON.parse(body)
    } catch {
      data = undefined
    }
    frames.push({ op, data })
    at += 8 + length
  }
  return { frames, rest: buf.subarray(at) }
}

/** Where the Discord client may listen: discord-ipc-0..9, also in the Flatpak and Snap folders on Linux. */
export function socketPaths(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const ids = Array.from({ length: 10 }, (_, i) => `discord-ipc-${i}`)
  if (platform === "win32") return ids.map((id) => `\\\\?\\pipe\\${id}`)
  const base = env.XDG_RUNTIME_DIR || env.TMPDIR || env.TMP || env.TEMP || "/tmp"
  const dirs = [base, join(base, "app", "com.discordapp.Discord"), join(base, "snap.discord")]
  return dirs.flatMap((dir) => ids.map((id) => join(dir, id)))
}

export interface Activity {
  details: string
  state?: string
  timestamps?: { start?: number }
}

const RETRY_MS = 30_000

export class RichPresence {
  private socket: Socket | undefined
  private ready: Promise<boolean> | undefined
  private lastTry = 0
  private nonce = 0

  constructor(
    private readonly clientId: string,
    private readonly log: (message: string) => void,
    private readonly paths: string[] = socketPaths(),
  ) {}

  /** Shows the activity, or clears it with null. Connects first if needed (at most every 30 seconds). */
  async setActivity(activity: Activity | null): Promise<void> {
    try {
      if (!(await this.connected())) return
      this.socket?.write(
        encode(OP.frame, {
          cmd: "SET_ACTIVITY",
          args: { pid: process.pid, activity: activity ?? undefined },
          nonce: String(++this.nonce),
        }),
      )
    } catch (e) {
      this.log(`Discord Rich Presence: ${e instanceof Error ? e.message : String(e)}`)
      this.drop()
    }
  }

  dispose() {
    try {
      if (this.socket && !this.socket.destroyed) this.socket.end(encode(OP.close, {}))
    } catch {}
    this.drop()
  }

  private drop() {
    this.socket?.destroy()
    this.socket = undefined
    this.ready = undefined
  }

  private connected(): Promise<boolean> {
    if (this.ready) return this.ready
    if (Date.now() - this.lastTry < RETRY_MS) return Promise.resolve(false)
    this.lastTry = Date.now()
    this.ready = this.open().then((ok) => {
      if (!ok) this.ready = undefined
      return ok
    })
    return this.ready
  }

  private async open(): Promise<boolean> {
    for (const path of this.paths) {
      const socket = await new Promise<Socket | undefined>((resolve) => {
        const s = connect(path)
        s.once("connect", () => resolve(s))
        s.once("error", () => resolve(undefined))
      })
      if (!socket) continue
      if (await this.handshake(socket)) return true
    }
    this.log("Discord Rich Presence: Discord is not running or refused the connection")
    return false
  }

  private handshake(socket: Socket): Promise<boolean> {
    return new Promise((resolve) => {
      let buf: Buffer = Buffer.alloc(0)
      let settled = false
      const settle = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (!ok) socket.destroy()
        resolve(ok)
      }
      const timer = setTimeout(() => settle(false), 5000)
      socket.on("data", (chunk: Buffer) => {
        const { frames, rest } = decode(Buffer.concat([buf, chunk]))
        buf = rest
        for (const { op, data } of frames) {
          if (op === OP.ping) socket.write(encode(OP.pong, data ?? {}))
          else if (op === OP.close) {
            this.log(`Discord Rich Presence: closed by Discord (${data?.message ?? data?.code ?? "no reason"})`)
            settle(false)
            if (this.socket === socket) this.drop()
          } else if (op === OP.frame && data?.evt === "READY") {
            this.socket = socket
            settle(true)
          } else if (op === OP.frame && data?.evt === "ERROR")
            this.log(`Discord Rich Presence: ${data?.data?.message ?? "error"}`)
        }
      })
      socket.on("error", (e) => {
        this.log(`Discord Rich Presence: ${e.message}`)
        settle(false)
      })
      socket.on("close", () => {
        settle(false)
        if (this.socket === socket) {
          this.socket = undefined
          this.ready = undefined
        }
      })
      socket.write(encode(OP.handshake, { v: 1, client_id: this.clientId }))
    })
  }
}
