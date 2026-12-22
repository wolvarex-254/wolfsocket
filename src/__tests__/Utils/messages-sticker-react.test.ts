import { proto } from 'protococktail'
import { generateWAMessageContent, getContentType, normalizeMessageContent } from '../../Utils/messages'
import type { ILogger } from '../../Utils/logger'

const WEBP_PIXEL = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==', 'base64')

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
} as ILogger

const OPTS = {
	logger,
	upload: async () => ({
		mediaUrl: 'https://mmg.whatsapp.net/test',
		directPath: '/test/sticker.enc'
	})
}

const parentKey = {
	remoteJid: '120363000000000000@g.us',
	fromMe: false,
	id: 'PARENT123',
	participant: '100000000002@s.whatsapp.net'
}

describe('generateWAMessageContent stickerReact', () => {
	it('builds a stickerMessage with a STICKER_ANNOTATION association to the parent key', async () => {
		const m = await generateWAMessageContent(
			{ stickerReact: { key: parentKey, sticker: WEBP_PIXEL, isAnimated: true } },
			OPTS
		)

		expect(m.stickerMessage).toBeTruthy()
		expect(m.stickerMessage?.isAnimated).toBe(true)
		expect(Number(m.messageContextInfo?.messageAssociation?.associationType)).toBe(11)
		expect(m.messageContextInfo?.messageAssociation?.parentMessageKey).toEqual(parentKey)
	})

	it('round-trips through the protobuf wire encoding', async () => {
		const m = await generateWAMessageContent({ stickerReact: { key: parentKey, sticker: WEBP_PIXEL } }, OPTS)
		const decoded = proto.Message.decode(proto.Message.encode(m).finish())

		expect(decoded.stickerMessage).toBeTruthy()
		expect(Number(decoded.messageContextInfo?.messageAssociation?.associationType)).toBe(
			proto.MessageAssociation.AssociationType.STICKER_ANNOTATION
		)
		expect(decoded.messageContextInfo?.messageAssociation?.parentMessageKey).toMatchObject({
			remoteJid: parentKey.remoteJid,
			id: parentKey.id,
			participant: parentKey.participant
		})
		// receive side: content type resolves to the sticker, association survives normalize
		expect(getContentType(decoded)).toBe('stickerMessage')
		expect(normalizeMessageContent(decoded)?.messageContextInfo?.messageAssociation?.parentMessageKey?.id).toBe(
			parentKey.id
		)
	})

	it('rejects a stickerReact without a parent key id', async () => {
		await expect(
			generateWAMessageContent(
				{ stickerReact: { key: { remoteJid: parentKey.remoteJid }, sticker: WEBP_PIXEL } },
				OPTS
			)
		).rejects.toThrow('stickerReact needs the key')
	})
})
