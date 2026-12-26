import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { MediaConnInfo } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import { uploadThroughFetch } from '../TestUtils/runtime'

const me = '11111:1@s.whatsapp.net'
const group = '33333@g.us'
const WEBP_PIXEL = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==', 'base64')
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const mediaConn: MediaConnInfo = {
	auth: 'test-auth',
	ttl: 60,
	hosts: [{ hostname: 'upload.example.test', maxContentLengthBytes: 1024 }],
	fetchDate: new Date()
}

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {}
			}
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('sticker reactions', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	uploadThroughFetch()

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => Response.json({ direct_path: '/test-media', handle: 'upload-handle' }))
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('sendStickerReaction sends a sticker associated to the parent message', async () => {
		const parent = await sock.sendMessage(group, { text: 'react to me' }, { messageId: 'parent' })
		const sent = await sock.sendStickerReaction(group, parent!.key, WEBP_PIXEL)

		expect(sent?.message?.stickerMessage).toBeTruthy()
		expect(Number(sent?.message?.messageContextInfo?.messageAssociation?.associationType)).toBe(11)
		expect(sent?.message?.messageContextInfo?.messageAssociation?.parentMessageKey).toMatchObject({
			remoteJid: group,
			id: 'parent'
		})

		// the stanza must name the association too (like HD/media-poll
		// children); protobuf-only annotations never attach on phones
		const stanza = sendNode.mock.calls.at(-1)?.[0]
		const meta = Array.isArray(stanza?.content)
			? stanza.content.find(node => node.tag === 'meta')
			: undefined
		expect(meta?.attrs.message_association_type).toBe('sticker_annotation')
	})

	it('sendMessage stickerReact content carries the same association', async () => {
		const sent = await sock.sendMessage(group, {
			stickerReact: { key: { remoteJid: group, fromMe: false, id: 'other' }, sticker: WEBP_PIXEL }
		})

		expect(Number(sent?.message?.messageContextInfo?.messageAssociation?.associationType)).toBe(11)
		expect(sent?.message?.messageContextInfo?.messageAssociation?.parentMessageKey?.id).toBe('other')
	})

	it('rejects a sticker reaction whose key belongs to another chat', async () => {
		await expect(
			sock.sendStickerReaction(group, { remoteJid: '44444@g.us', fromMe: false, id: 'x' }, WEBP_PIXEL)
		).rejects.toThrow('Sticker reaction key must match the destination chat')
	})

	it('rejects combining stickerReact with an explicit association', async () => {
		await expect(
			sock.sendMessage(group, {
				stickerReact: { key: { remoteJid: group, fromMe: false, id: 'x' }, sticker: WEBP_PIXEL },
				association: { type: 'MEDIA_ALBUM', parent: { remoteJid: group, fromMe: true, id: 'y' } }
			})
		).rejects.toThrow('stickerReact already carries')
	})
})
