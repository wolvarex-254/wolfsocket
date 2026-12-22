import { Boom } from '@hapi/boom'
import type { WAMediaUpload, WAMessageContent } from '../Types'
import { isJidBot, isJidMetaAI, isJidNewsletter, isJidStatusBroadcast } from '../WABinary'
import type { ILogger } from './logger'
import { getAudioDuration, getAudioWaveform, getStream } from './messages-media'

/** WAWebSoundStickerUtils.MAX_STICKER_AUDIO_BYTES */
const MAX_STICKER_SOUND_BYTES = 1_000_000

/** default of WA Web's `sound_sticker_max_sound_duration_ms` */
const MAX_STICKER_SOUND_SECONDS = 30

/**
 * Largest sticker read into memory to validate it before upload. Stickers are
 * normally well under 1 MB; the cap only stops a stray huge file or URL from
 * being buffered whole (same bound as sticker-pack source images).
 */
const MAX_SOUND_STICKER_BYTES = 16 * 1024 * 1024

/** WA Web never attaches a sound in channels, statuses or bot chats (WAWebSoundStickerUtils.canCarryStickerAudio) */
export const canCarryStickerSound = (jid: string | undefined) =>
	!jid || !(isJidNewsletter(jid) || isJidStatusBroadcast(jid) || isJidBot(jid) || isJidMetaAI(jid))

/** WA Web plays Opus in Ogg and MP4/M4A only; it drops every other format */
const detectSoundMimetype = (sound: Buffer) => {
	if (sound.toString('latin1', 0, 4) === 'OggS' && sound.subarray(0, 512).includes('OpusHead')) {
		return 'audio/ogg; codecs=opus'
	}

	if (sound.toString('latin1', 4, 8) === 'ftyp') {
		return 'audio/mp4'
	}
}

const readUpload = async (media: WAMediaUpload, opts: RequestInit | undefined, maxBytes: number, label: string) => {
	const { stream } = await getStream(media, opts)
	const chunks: Buffer[] = []
	let length = 0
	for await (const chunk of stream) {
		length += chunk.length
		if (length > maxBytes) {
			// leaving the loop early destroys the stream
			throw new Boom(label, { statusCode: 400 })
		}

		chunks.push(Buffer.from(chunk))
	}

	return Buffer.concat(chunks)
}

/** Reads a sticker's sound and checks the limits past which WhatsApp Web would drop it */
export const readStickerSound = async (sound: WAMediaUpload, opts?: RequestInit, logger?: ILogger) => {
	const audio = await readUpload(sound, opts, MAX_STICKER_SOUND_BYTES, 'Sticker sound must not be larger than 1 MB')
	const mimetype = detectSoundMimetype(audio)
	if (!mimetype) {
		throw new Boom('Sticker sound must be Ogg Opus or MP4/M4A audio', { statusCode: 400 })
	}

	const duration = await getAudioDuration(audio)
	if (!duration || duration > MAX_STICKER_SOUND_SECONDS) {
		throw new Boom(`Sticker sound must be readable and at most ${MAX_STICKER_SOUND_SECONDS} seconds long`, {
			statusCode: 400,
			data: { duration }
		})
	}

	// best effort, like voice notes: the waveform is a rendering hint, and a
	// decoder miss must not cost the sound itself
	const waveform = await getAudioWaveform(audio, logger).catch(() => undefined)
	return { audio, mimetype, seconds: Math.ceil(duration), ...(waveform ? { waveform } : {}) }
}

/** The image format a buffer actually is, for error messages; `undefined` when unrecognized */
const detectImageFormat = (buffer: Buffer): string | undefined => {
	if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return 'PNG'
	}

	if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
		return 'JPEG'
	}

	if (buffer.toString('latin1', 0, 4) === 'GIF8') {
		return 'GIF'
	}

	if (buffer.toString('latin1', 0, 2) === 'BM') {
		return 'BMP'
	}

	return undefined
}

const isWebp = (buffer: Buffer) =>
	buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP'

/**
 * Canvas size from a WebP header (VP8X, VP8L or lossy VP8), when parseable.
 * Receivers lay the sticker out from `width`/`height` before downloading, so
 * sending the real size beats leaving them to guess a square.
 */
export const webpDimensions = (buffer: Buffer): { width: number; height: number } | undefined => {
	if (!isWebp(buffer)) {
		return undefined
	}

	const chunk = buffer.toString('latin1', 12, 16)
	if (chunk === 'VP8X' && buffer.length >= 30) {
		// canvas width/height minus one, 24-bit little-endian after the flags
		return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 }
	}

	if (chunk === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
		// 14 bits each of width-1 then height-1, packed little-endian
		const packed = buffer.readUInt32LE(21)
		return { width: (packed & 0x3fff) + 1, height: ((packed >> 14) & 0x3fff) + 1 }
	}

	if (
		chunk === 'VP8 ' &&
		buffer.length >= 30 &&
		buffer[23] === 0x9d &&
		buffer[24] === 0x01 &&
		buffer[25] === 0x2a
	) {
		// 14-bit dimensions after the frame tag and start code; top 2 bits are scale
		return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
	}

	return undefined
}

/**
 * Reads the sticker half of a sticker-with-sound and checks it really is WebP.
 *
 * WhatsApp renders stickers as WebP only: a PNG/JPEG buffer labelled
 * `image/webp` uploads fine but arrives as a broken sticker with no sound
 * badge (live-checked 2026-12-22 — the same sound on a proper WebP, static or
 * animated, plays). Rejecting here turns that silent failure into a fixable
 * error. Buffer, stream and URL inputs are all read and checked.
 */
export const readSoundSticker = async (sticker: WAMediaUpload, opts?: RequestInit) => {
	const buffer = await readUpload(
		sticker,
		opts,
		MAX_SOUND_STICKER_BYTES,
		'Sticker with sound must not be larger than 16 MB'
	)
	if (!isWebp(buffer)) {
		const format = detectImageFormat(buffer)
		throw new Boom(
			`Sticker with sound must be a WebP image${format ? `, got ${format}` : ''}; ` +
				'convert it to WebP first (static or animated both work), a renamed PNG/JPEG will not render',
			{ statusCode: 400, data: { format } }
		)
	}

	return { sticker: buffer, ...webpDimensions(buffer) }
}

/** Wraps a sticker that has a sound in `audioStickerMessage`, as WAWebE2EProtoGenerator does */
export const wrapSoundSticker = (content: WAMessageContent): WAMessageContent => {
	const { stickerMessage, ...rest } = content
	return stickerMessage?.audioMessage ? { ...rest, audioStickerMessage: { message: { stickerMessage } } } : content
}
