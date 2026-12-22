import { proto } from 'protococktail'
import {
	fetchNewsletterMessages,
	fetchNewsletterMessageUpdates,
	parseNewsletterMessageRecord,
	parseNewsletterMessageRecords
} from '../../Socket/newsletterMessages'
import type { BinaryNode } from '../../WABinary'

const CHANNEL = '120363433382945058@newsletter'

const plaintext = (text: string) =>
	Buffer.from(proto.Message.encode(proto.Message.create({ conversation: text })).finish())

const recordNode = (serverId: string, text: string): BinaryNode => ({
	tag: 'message',
	attrs: { server_id: serverId, id: `3EB0${serverId}`, type: 'text', t: '1797948757' },
	content: [
		{ tag: 'views_count', attrs: { count: '12' } },
		{
			tag: 'reactions',
			attrs: {},
			content: [{ tag: 'reaction', attrs: { code: '🔥', count: '3' } }]
		},
		{ tag: 'plaintext', attrs: {}, content: plaintext(text) }
	]
})

describe('parseNewsletterMessageRecord', () => {
	it('parses ids, counters and plaintext proto', () => {
		const record = parseNewsletterMessageRecord(recordNode('104', 'hello channel'))
		expect(record.serverId).toBe('104')
		expect(record.id).toBe('3EB0104')
		expect(record.type).toBe('text')
		expect(record.messageTimestamp).toBe(1797948757)
		expect(record.views).toBe(12)
		expect(record.reactions).toEqual([{ code: '🔥', count: 3 }])
		expect(record.message?.conversation).toBe('hello channel')
	})

	it('tolerates records without counters or plaintext', () => {
		const record = parseNewsletterMessageRecord({
			tag: 'message',
			attrs: { server_id: '105' }
		})
		expect(record.serverId).toBe('105')
		expect(record.views).toBeUndefined()
		expect(record.reactions).toEqual([])
		expect(record.message).toBeUndefined()
	})

	it('survives undecodable plaintext', () => {
		const record = parseNewsletterMessageRecord({
			tag: 'message',
			attrs: { server_id: '106' },
			content: [{ tag: 'plaintext', attrs: {}, content: Buffer.from([0xff, 0xff, 0xff]) }]
		})
		expect(record.serverId).toBe('106')
		expect(record.message).toBeUndefined()
	})
})

describe('fetchNewsletterMessages', () => {
	it('sends the messages IQ to the server and parses records', async () => {
		let sent: BinaryNode | undefined
		const query = async (node: BinaryNode) => {
			sent = node
			return {
				tag: 'iq',
				attrs: {},
				content: [
					{
						tag: 'messages',
						attrs: {},
						content: [recordNode('104', 'newest'), recordNode('103', 'older')]
					}
				]
			}
		}

		const { messages } = await fetchNewsletterMessages(CHANNEL, 5, undefined, {
			query,
			generateMessageTag: () => 'tag-1'
		})

		expect(sent?.attrs).toMatchObject({ type: 'get', xmlns: 'newsletter', to: '@s.whatsapp.net' })
		const child = (sent?.content as BinaryNode[])[0]
		expect(child?.tag).toBe('messages')
		expect(child?.attrs).toEqual({ type: 'jid', jid: CHANNEL, count: '5' })
		expect(messages.map(m => m.serverId)).toEqual(['104', '103'])
	})

	it('passes the before cursor only when set', async () => {
		let sent: BinaryNode | undefined
		const query = async (node: BinaryNode) => {
			sent = node
			return { tag: 'iq', attrs: {}, content: [] }
		}

		await fetchNewsletterMessages(CHANNEL, 5, '104', { query, generateMessageTag: () => 'tag-1' })
		expect((sent?.content as BinaryNode[])[0]?.attrs.before).toBe('104')

		await fetchNewsletterMessages(CHANNEL, 5, 0, { query, generateMessageTag: () => 'tag-1' })
		expect((sent?.content as BinaryNode[])[0]?.attrs.before).toBeUndefined()
	})
})

describe('fetchNewsletterMessageUpdates', () => {
	it('sends message_updates to the channel and omits zero cursors', async () => {
		let sent: BinaryNode | undefined
		const query = async (node: BinaryNode) => {
			sent = node
			return {
				tag: 'iq',
				attrs: {},
				content: [{ tag: 'message_updates', attrs: {}, content: [recordNode('104', 'x')] }]
			}
		}

		const { messages } = await fetchNewsletterMessageUpdates(CHANNEL, 5, 0, undefined, {
			query,
			generateMessageTag: () => 'tag-1'
		})

		expect(sent?.attrs.to).toBe(CHANNEL)
		const child = (sent?.content as BinaryNode[])[0]
		expect(child?.tag).toBe('message_updates')
		expect(child?.attrs).toEqual({ count: '5' })
		expect(messages[0]?.serverId).toBe('104')
		expect(messages[0]?.views).toBe(12)
	})

	it('includes since/after cursors when set', async () => {
		let sent: BinaryNode | undefined
		const query = async (node: BinaryNode) => {
			sent = node
			return { tag: 'iq', attrs: {}, content: [] }
		}

		await fetchNewsletterMessageUpdates(CHANNEL, 5, 1797940000, 100, {
			query,
			generateMessageTag: () => 'tag-1'
		})
		expect((sent?.content as BinaryNode[])[0]?.attrs).toEqual({
			count: '5',
			since: '1797940000',
			after: '100'
		})
	})
})

describe('live_updates records', () => {
	it('parses the notification record shape', () => {
		const liveUpdates: BinaryNode = {
			tag: 'live_updates',
			attrs: {},
			content: [recordNode('104', 'live')]
		}
		const messages = parseNewsletterMessageRecords(liveUpdates)
		expect(messages).toHaveLength(1)
		expect(messages[0]?.serverId).toBe('104')
		expect(messages[0]?.reactions).toEqual([{ code: '🔥', count: 3 }])
	})
})
