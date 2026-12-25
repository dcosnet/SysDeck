/**
 * Minimal RFC 6455 WebSocket server side for node:http (text frames,
 * ping/pong, close, fragmented messages). Enough for fester's event stream;
 * no extensions, no binary messages, 1 MiB message limit.
 */

import { createHash } from 'crypto'
import type { IncomingMessage } from 'http'
import type { Duplex } from 'stream'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_MESSAGE = 1024 * 1024

export const OPEN = 1
export const CLOSED = 3

export class WsClient {
  readyState = OPEN
  private buf = Buffer.alloc(0)
  private fragments: Buffer[] = []
  onMessage: (text: string) => void = () => undefined
  onClose: () => void = () => undefined

  constructor(private socket: Duplex) {
    socket.on('data', (d: Buffer) => this.feed(d))
    socket.on('close', () => this.closed())
    socket.on('error', () => this.closed())
  }

  send(text: string): void {
    if (this.readyState !== OPEN) return
    this.frame(0x1, Buffer.from(text, 'utf8'))
  }

  close(code = 1000): void {
    if (this.readyState !== OPEN) return
    const b = Buffer.alloc(2)
    b.writeUInt16BE(code)
    this.frame(0x8, b)
    this.socket.end()
    this.closed()
  }

  private closed() {
    if (this.readyState === CLOSED) return
    this.readyState = CLOSED
    this.onClose()
  }

  private frame(op: number, payload: Buffer) {
    const len = payload.length
    let head: Buffer
    if (len < 126) {
      head = Buffer.from([0x80 | op, len])
    } else if (len < 65536) {
      head = Buffer.alloc(4)
      head[0] = 0x80 | op
      head[1] = 126
      head.writeUInt16BE(len, 2)
    } else {
      head = Buffer.alloc(10)
      head[0] = 0x80 | op
      head[1] = 127
      head.writeBigUInt64BE(BigInt(len), 2)
    }
    this.socket.write(Buffer.concat([head, payload]))
  }

  private feed(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d])
    for (;;) {
      if (this.buf.length < 2) return
      const fin = (this.buf[0] & 0x80) !== 0
      const op = this.buf[0] & 0x0f
      const masked = (this.buf[1] & 0x80) !== 0
      let len = this.buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (this.buf.length < 4) return
        len = this.buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (this.buf.length < 10) return
        const big = this.buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009)
        len = Number(big)
        off = 10
      }
      if (!masked) return this.close(1002) // clients must mask
      if (len > MAX_MESSAGE) return this.close(1009)
      if (this.buf.length < off + 4 + len) return
      const mask = this.buf.subarray(off, off + 4)
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      this.buf = this.buf.subarray(off + 4 + len)

      if (op === 0x8) return this.close()
      if (op === 0x9) {
        this.frame(0xa, payload)
        continue
      }
      if (op === 0xa) continue
      if (op === 0x1 || op === 0x0) {
        this.fragments.push(payload)
        const total = this.fragments.reduce((a, b) => a + b.length, 0)
        if (total > MAX_MESSAGE) return this.close(1009)
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8')
          this.fragments = []
          try {
            this.onMessage(text)
          } catch {
            /* handler errors never kill the socket */
          }
        }
        continue
      }
      return this.close(1003) // binary / unknown opcodes
    }
  }
}

/** Complete the handshake; null when the request is not a valid upgrade. */
export function acceptUpgrade(req: IncomingMessage, socket: Duplex): WsClient | null {
  const key = req.headers['sec-websocket-key']
  if (
    String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    typeof key !== 'string' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key)
  ) {
    return null
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  return new WsClient(socket)
}
