import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import {
	extractMessageContent,
	generateWAMessageContent,
	generateWAMessageFromContent,
	getContentType,
	normalizeMessageContent
} from '../../Utils/messages'
import { isRealMessage } from '../../Utils/process-message'
import { webpDimensions } from '../../Utils/sticker-sound'
import { oggFile, opusHead } from '../TestUtils/audio'

const soundSticker = (): proto.IMessage =>
	proto.Message.decode(
		proto.Message.encode({
			messageContextInfo: { messageSecret: new Uint8Array(32) },
			audioStickerMessage: {
				message: {
					stickerMessage: {
						url: 'https://mmg.whatsapp.net/sticker',
						mimetype: 'image/webp',
						directPath: '/v/sticker',
						mediaKey: new Uint8Array(32),
						audioMessage: {
							url: 'https://mmg.whatsapp.net/audio',
							mimetype: 'audio/ogg; codecs=opus',
							directPath: '/v/audio',
							mediaKey: new Uint8Array(32),
							seconds: 5
						}
					}
				}
			}
		}).finish()
	)

describe('sound sticker (audioStickerMessage)', () => {
	it('unwraps to the inner stickerMessage when normalizing', () => {
		const content = normalizeMessageContent(soundSticker())

		expect(getContentType(content)).toBe('stickerMessage')
		expect(content?.stickerMessage?.mimetype).toBe('image/webp')
		expect(content?.stickerMessage?.audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
		expect(content?.stickerMessage?.audioMessage?.seconds).toBe(5)
	})

	it('exposes the sticker as downloadable media content', () => {
		const content = extractMessageContent(soundSticker())

		expect(getContentType(content)).toBe('stickerMessage')
		expect(content?.stickerMessage?.directPath).toBe('/v/sticker')
	})

	it('counts as a real message', () => {
		expect(isRealMessage({ key: { remoteJid: '123@g.us', id: 'ABC' }, message: soundSticker() })).toBe(true)
	})
})

// VP8L header declaring a 512x512 canvas: 0x2f signature, then width-1 and
// height-1 as 14-bit fields packed little-endian (511 | 511 << 14)
const webp = Buffer.from('RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\xff\xc1\x7f\0\x10\x07\x10\x11\x11\x88\x88\xfe\x07\0', 'latin1')

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])

const opus = (seconds: number) => oggFile(opusHead(0), 48000 * seconds)

describe('webpDimensions', () => {
	it('reads VP8L, VP8X and lossy VP8 headers', () => {
		expect(webpDimensions(webp)).toEqual({ width: 512, height: 512 })

		const vp8x = Buffer.alloc(30)
		vp8x.write('RIFF', 0, 'latin1')
		vp8x.write('WEBP', 8, 'latin1')
		vp8x.write('VP8X', 12, 'latin1')
		vp8x.writeUIntLE(319, 24, 3) // canvas width - 1
		vp8x.writeUIntLE(239, 27, 3) // canvas height - 1
		expect(webpDimensions(vp8x)).toEqual({ width: 320, height: 240 })

		const vp8 = Buffer.alloc(30)
		vp8.write('RIFF', 0, 'latin1')
		vp8.write('WEBP', 8, 'latin1')
		vp8.write('VP8 ', 12, 'latin1')
		vp8[23] = 0x9d
		vp8[24] = 0x01
		vp8[25] = 0x2a
		vp8.writeUInt16LE(512, 26)
		vp8.writeUInt16LE(384, 28)
		expect(webpDimensions(vp8)).toEqual({ width: 512, height: 384 })

		expect(webpDimensions(png)).toBeUndefined()
	})
})

describe('sending a sticker with sound', () => {
	const jid = '123@g.us'
	const upload = jest.fn(async (_: unknown, { mediaType }: { mediaType: string }) => ({
		mediaUrl: `https://mmg.whatsapp.net/${mediaType}`,
		directPath: `/${mediaType}`
	}))
	const options = (to = jid) => ({ upload, jid: to, userJid: '1@s.whatsapp.net' }) as any

	beforeEach(() => upload.mockClear())

	it('uploads both files and wraps the sticker in audioStickerMessage', async () => {
		const content = await generateWAMessageContent({ sticker: webp, sound: opus(2.5) }, options())

		expect(upload.mock.calls.map(([, { mediaType }]) => mediaType).sort()).toEqual(['audio', 'sticker'])
		expect(content.stickerMessage).toBeFalsy()
		const sticker = content.audioStickerMessage?.message?.stickerMessage
		expect(sticker?.directPath).toBe('/sticker')
		// dimensions come from the WebP header when the caller did not set them
		expect(sticker?.width).toBe(512)
		expect(sticker?.height).toBe(512)
		expect(sticker?.audioMessage).toMatchObject({
			directPath: '/audio',
			mimetype: 'audio/ogg; codecs=opus',
			seconds: 3
		})
		expect(sticker?.audioMessage?.mediaKey).toHaveLength(32)
		expect(sticker?.audioMessage?.mediaKey).not.toEqual(sticker?.mediaKey)
	})

	it('keeps mentions and quotes on the sticker', async () => {
		const content = await generateWAMessageContent(
			{ sticker: webp, sound: opus(1), contextInfo: { mentionedJid: ['2@s.whatsapp.net'] } } as any,
			options()
		)
		const quoted = {
			key: { remoteJid: jid, id: 'Q', participant: '2@s.whatsapp.net' },
			message: { conversation: 'hi' }
		}
		const msg = generateWAMessageFromContent(jid, content, { ...options(), quoted })
		const context = msg.message?.audioStickerMessage?.message?.stickerMessage?.contextInfo
		expect(context?.mentionedJid).toEqual(['2@s.whatsapp.net'])
		expect(context?.stanzaId).toBe('Q')
	})

	it('sends a sticker without sound unwrapped', async () => {
		const content = await generateWAMessageContent({ sticker: webp }, options())
		expect(getContentType(content)).toBe('stickerMessage')
	})

	it.each([
		['another format', Buffer.from('ID3 not a supported format'), 'must be Ogg Opus'],
		['a sound over 30 seconds', opus(31), 'at most 30 seconds'],
		['a file over 1 MB', Buffer.concat([opus(1), Buffer.alloc(1_000_000)]), 'larger than 1 MB'],
		['an unreadable file', Buffer.from('\0\0\0\x08ftyp', 'latin1'), 'must be readable']
	])('rejects %s before uploading', async (_, sound, error) => {
		await expect(generateWAMessageContent({ sticker: webp, sound }, options())).rejects.toThrow(error)
		expect(upload).not.toHaveBeenCalled()
	})

	it.each([
		['PNG', png],
		['JPEG', jpeg],
		['unrecognized bytes', Buffer.from('not an image at all')]
	])('rejects a %s sticker with sound before uploading', async (format, sticker) => {
		await expect(generateWAMessageContent({ sticker, sound: opus(1) }, options())).rejects.toMatchObject({
			message: expect.stringContaining('must be a WebP image'),
			output: { statusCode: 400 }
		})
		if (format !== 'unrecognized bytes') {
			await expect(generateWAMessageContent({ sticker, sound: opus(1) }, options())).rejects.toThrow(
				`got ${format}`
			)
		}

		expect(upload).not.toHaveBeenCalled()
	})

	it.each(['1@newsletter', 'status@broadcast', '1@bot'])('rejects a sound for %s', async to => {
		await expect(generateWAMessageContent({ sticker: webp, sound: opus(1) }, options(to))).rejects.toThrow(
			'cannot be sent'
		)
		expect(upload).not.toHaveBeenCalled()
	})

	it('forwards a sound sticker wrapped, and without its sound to a status', async () => {
		const forward = { key: { remoteJid: jid, id: 'F' }, message: soundSticker() }
		const toGroup = await generateWAMessageContent({ forward }, options())
		expect(toGroup.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath).toBe('/v/audio')

		const toStatus = await generateWAMessageContent({ forward }, options('status@broadcast'))
		expect(toStatus.audioStickerMessage).toBeFalsy()
		expect(toStatus.stickerMessage?.directPath).toBe('/v/sticker')
		expect(toStatus.stickerMessage?.audioMessage).toBeFalsy()
	})

	it('quotes a sound sticker without its sound and leaves the original alone', () => {
		const quoted = { key: { remoteJid: jid, id: 'Q', participant: '2@s.whatsapp.net' }, message: soundSticker() }
		const msg = generateWAMessageFromContent(jid, { extendedTextMessage: { text: 'x' } }, { ...options(), quoted })
		const quote = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
		expect(quote?.stickerMessage?.directPath).toBe('/v/sticker')
		expect(quote?.stickerMessage?.audioMessage).toBeFalsy()
		expect(quoted.message.audioStickerMessage?.message?.stickerMessage?.audioMessage).toBeTruthy()
	})
})
