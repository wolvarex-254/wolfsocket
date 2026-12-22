import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const GROUP = '120363000000000000@g.us'
const BOT = '867051314767696@bot'

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
		authState: { creds: { me: { id: '1:1@s.whatsapp.net' } } },
		ev: Object.assign(new EventEmitter(), { createBufferedFunction: <T>(fn: T) => fn }),
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		upsertMessage: async () => {},
		cleanDirtyBits: async () => {},
		learnUsernames: () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeGroupsSocket } = await import('../../Socket/groups')
const { META_AI_BOT_JID } = await import('../../WABinary')

const actionResult = (action: string, attrs: BinaryNode['attrs']): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: action, attrs: {}, content: [{ tag: 'participant', attrs }] }]
})

const metadataResult = (size: number, participants: BinaryNode['attrs'][]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'group',
			attrs: {
				id: '120363000000000000',
				subject: 'test',
				size: String(size),
				creation: '1700000000',
				s_t: '1700000000'
			},
			content: participants.map(attrs => ({ tag: 'participant', attrs }))
		}
	]
})

const HUMAN = { jid: '100000000001@s.whatsapp.net' }
const HUMAN2 = { jid: '100000000002@s.whatsapp.net' }

describe('Meta AI group helpers', () => {
	const sock = makeGroupsSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => query.mockReset())

	it('exports the bot participant jid', () => {
		expect(META_AI_BOT_JID).toBe(BOT)
	})

	it('addMetaAIToGroup sends the bot participant add and maps 200 to added', async () => {
		query.mockResolvedValue(actionResult('add', { jid: BOT }))

		const result = await sock.addMetaAIToGroup(GROUP)

		expect(result).toEqual({ status: '200', added: true, alreadyMember: false })
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { type: 'set', xmlns: 'w:g2', to: GROUP },
			content: [{ tag: 'add', attrs: {}, content: [{ tag: 'participant', attrs: { jid: BOT } }] }]
		})
	})

	it('addMetaAIToGroup maps 409 to alreadyMember', async () => {
		query.mockResolvedValue(actionResult('add', { jid: BOT, error: '409' }))

		await expect(sock.addMetaAIToGroup(GROUP)).resolves.toEqual({
			status: '409',
			added: false,
			alreadyMember: true
		})
	})

	it('addMetaAIToGroup maps a refusal to neither flag', async () => {
		query.mockResolvedValue(actionResult('add', { jid: BOT, error: '403' }))

		await expect(sock.addMetaAIToGroup(GROUP)).resolves.toEqual({
			status: '403',
			added: false,
			alreadyMember: false
		})
	})

	it('removeMetaAIFromGroup sends the bot participant remove and maps 200 to removed', async () => {
		query.mockResolvedValue(actionResult('remove', { jid: BOT }))

		const result = await sock.removeMetaAIFromGroup(GROUP)

		expect(result).toEqual({ status: '200', removed: true })
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { type: 'set', xmlns: 'w:g2', to: GROUP },
			content: [{ tag: 'remove', attrs: {}, content: [{ tag: 'participant', attrs: { jid: BOT } }] }]
		})
	})

	it('removeMetaAIFromGroup maps a refusal to removed false', async () => {
		query.mockResolvedValue(actionResult('remove', { jid: BOT, error: '401' }))

		await expect(sock.removeMetaAIFromGroup(GROUP)).resolves.toEqual({ status: '401', removed: false })
	})

	it.each(['addMetaAIToGroup', 'removeMetaAIFromGroup', 'isMetaAIInGroup'] as const)(
		'%s rejects a non-group jid with a 400 before querying',
		async method => {
			await expect(sock[method]('100000000001@s.whatsapp.net')).rejects.toMatchObject({
				output: { statusCode: 400 }
			})
			expect(query).not.toHaveBeenCalled()
		}
	)

	it('isMetaAIInGroup is true when size exceeds the listed participants (bot omitted from the IQ)', async () => {
		query.mockResolvedValue(metadataResult(3, [HUMAN, HUMAN2]))

		await expect(sock.isMetaAIInGroup(GROUP)).resolves.toBe(true)
	})

	it('isMetaAIInGroup is false when size matches the listed participants', async () => {
		query.mockResolvedValue(metadataResult(2, [HUMAN, HUMAN2]))

		await expect(sock.isMetaAIInGroup(GROUP)).resolves.toBe(false)
	})

	it('isMetaAIInGroup is true when the bot is listed as a participant', async () => {
		query.mockResolvedValue(metadataResult(3, [HUMAN, HUMAN2, { jid: BOT }]))

		await expect(sock.isMetaAIInGroup(GROUP)).resolves.toBe(true)
	})

	it('isMetaAIInGroup is true when a LID participant carries the bot phone number', async () => {
		query.mockResolvedValue(
			metadataResult(3, [HUMAN, HUMAN2, { jid: '200000000003@lid', phone_number: '867051314767696@s.whatsapp.net' }])
		)

		await expect(sock.isMetaAIInGroup(GROUP)).resolves.toBe(true)
	})
})
