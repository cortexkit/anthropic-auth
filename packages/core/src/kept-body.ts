import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { hasFallbackCreditInRequest } from './fallback-credit.ts'

export const CACHE_KEEP_MAX_BODY_BYTES = 64 * 1024 * 1024
export const MAX_CACHE_KEEP_RECORD_BYTES =
  2 * CACHE_KEEP_MAX_BODY_BYTES + 64 * 1024

const compress = promisify(gzip)
const decompress = promisify(gunzip)
type Encoding = 'record' | 'utf8' | 'utf16le'

export async function inflateCacheKeepRecord(bytes: Buffer) {
  return (
    await decompress(bytes, { maxOutputLength: MAX_CACHE_KEEP_RECORD_BYTES })
  ).toString('utf8')
}

/** One accepted request, shared by its live target and any pending disk write. */
export class KeptBody {
  readonly bytes: number
  #hash: string | undefined
  #text: string | undefined
  #sealed: { bytes: Buffer; encoding: Encoding } | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #sealing: Promise<void> | undefined
  #beforeDrop: ((text: string) => void) | undefined
  #owners = 1

  static hashText(text: string) {
    return createHash('sha256').update(text).digest('hex')
  }

  constructor(
    text: string,
    bytes = Buffer.byteLength(text),
    readonly hasFallbackCredit = hasFallbackCreditInRequest(text),
  ) {
    this.#text = text
    this.bytes = bytes
  }

  get hash() {
    if (this.#hash !== undefined) return this.#hash
    if (this.#text === undefined)
      throw new Error('Kept request body is no longer available')
    this.#hash = KeptBody.hashText(this.#text)
    return this.#hash
  }

  retain() {
    this.#owners++
    return this
  }

  release() {
    if (--this.#owners !== 0) return
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#text = undefined
    this.#sealed = undefined
    this.#beforeDrop = undefined
  }

  /** Synchronous callers can inspect only text that is already in memory. */
  unsealedText() {
    return this.#text
  }

  matches(text: string) {
    if (this.#text !== undefined) return this.#text === text
    return (
      this.#sealed !== undefined &&
      Buffer.byteLength(text) === this.bytes &&
      KeptBody.hashText(text) === this.#hash
    )
  }

  beforeDrop(action?: (text: string) => void) {
    this.#beforeDrop = action
  }

  async text(): Promise<string> {
    if (this.#text !== undefined) return this.#text
    const sealed = this.#sealed
    if (!sealed) throw new Error('Kept request body is no longer available')
    if (sealed.encoding !== 'record') {
      const maxOutputLength = Math.max(
        1,
        this.bytes * (sealed.encoding === 'utf16le' ? 2 : 1),
      )
      return (await decompress(sealed.bytes, { maxOutputLength })).toString(
        sealed.encoding,
      )
    }
    const value: unknown = JSON.parse(
      await inflateCacheKeepRecord(sealed.bytes),
    )?.bodyText
    if (typeof value !== 'string') throw new Error('Invalid kept request body')
    return value
  }

  scheduleSeal(delay: number) {
    if (
      this.#text === undefined ||
      this.#sealing ||
      (this.#timer && delay !== 0)
    )
      return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(this.#sealOnTimer, delay)
    this.#timer.unref?.()
  }

  #sealOnTimer = () => {
    this.#timer = undefined
    void this.seal().catch(() => {
      // Keep the text replayable if zlib could not compact it.
    })
  }

  /** Only offer a record if its bodyText is the exact string this holder owns. */
  seal(recordBytes?: Buffer): Promise<void> {
    if (this.#text === undefined) return Promise.resolve()
    if (this.#sealing) return this.#sealing
    if (recordBytes) {
      this.#finishSeal('record', recordBytes)
      return Promise.resolve()
    }
    // UTF-8 would replace unpaired surrogates in the original JS string.
    const encoding = this.#text.isWellFormed() ? 'utf8' : 'utf16le'
    this.#sealing = compress(
      encoding === 'utf8' ? this.#text : Buffer.from(this.#text, encoding),
    )
      .then(this.#finishSeal.bind(undefined, encoding))
      .finally(this.#compactionFinished)
    return this.#sealing
  }

  #finishSeal = (encoding: Encoding, bytes: Buffer) => {
    if (this.#text === undefined) return
    // A new acceptance does not need to hash its body until it is compared or
    // about to lose the original string.
    this.#hash ??= KeptBody.hashText(this.#text)
    this.#beforeDrop?.(this.#text)
    this.#sealed = { bytes, encoding }
    this.#text = undefined
    this.#beforeDrop = undefined
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #compactionFinished = () => {
    this.#sealing = undefined
  }
}
