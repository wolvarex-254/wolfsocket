import { proto } from 'protococktail'
import type { NewsletterFetchResult, NewsletterMessageRecord } from '../Types/Newsletter'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } from '../WABinary'

export type NewsletterMessagesQueryDeps = {
	query: (node: BinaryNode) => Promise<BinaryNode>
	generateMessageTag: () => string
}

/**
 * Parse one channel post record node. Shared by the fetch IQ results and
 * the <live_updates> notification, which carry the same record shape.
 * Tolerant by design: counters/plaintext are optional and a record that
 * fails proto decode still surfaces its ids and tallies.
 */
export const parseNewsletterMessageRecord = (node: BinaryNode): NewsletterMessageRecord => {
	const viewsNode = getBinaryNodeChild(node, 'views_count')
	const reactionsNode = getBinaryNodeChild(node, 'reactions')
	const reactions = reactionsNode
		? getBinaryNodeChildren(reactionsNode, 'reaction')
				.filter(reaction => reaction.attrs.code)
				.map(reaction => ({
					code: reaction.attrs.code!,
					count: parseInt(reaction.attrs.count || '0', 10) || 0
				}))
		: []

	let message: proto.IMessage | undefined
	const plaintextNode = getBinaryNodeChild(node, 'plaintext')
	if (plaintextNode?.content) {
		try {
			const contentBuf =
				typeof plaintextNode.content === 'string'
					? Buffer.from(plaintextNode.content, 'binary')
					: Buffer.from(plaintextNode.content as Uint8Array)
			message = proto.Message.decode(contentBuf)
		} catch {
			message = undefined
		}
	}

	return {
		id: node.attrs.id || undefined,
		serverId: node.attrs.server_id || undefined,
		type: node.attrs.type || undefined,
		messageTimestamp: node.attrs.t ? +node.attrs.t : undefined,
		views: viewsNode?.attrs.count ? parseInt(viewsNode.attrs.count, 10) : undefined,
		reactions,
		message,
		raw: node
	}
}

/** Parse every <message> record under a container node (or the node itself). */
export const parseNewsletterMessageRecords = (container: BinaryNode): NewsletterMessageRecord[] =>
	getBinaryNodeChildren(container, 'message').map(parseNewsletterMessageRecord)

/**
 * Fetch a channel's posts, newest first, paginated by server id:
 * `before` fetches posts older than that server id.
 *
 * Wire shape (whatsmeow GetNewsletterMessages): an IQ get,
 * xmlns="newsletter", addressed to the server (s.whatsapp.net) — not
 * the channel — with a `<messages type="jid" jid="<channel>" count
 * before?>` child. The result holds `<message>` records carrying
 * server_id/id/type/t, view + reaction counters and the plaintext
 * proto.Message.
 *
 * Before 1.1.6 this name sent the <message_updates> counters query
 * instead (upstream Baileys misnomer) and returned the raw node; that
 * query is now newsletterFetchMessageUpdates.
 */
export const fetchNewsletterMessages = async (
	jid: string,
	count: number,
	before: string | number | undefined,
	deps: NewsletterMessagesQueryDeps
): Promise<NewsletterFetchResult> => {
	const attrs: Record<string, string> = {
		type: 'jid',
		jid,
		count: count.toString()
	}
	if (before !== undefined && before !== '' && before !== 0) {
		attrs.before = before.toString()
	}

	const raw = await deps.query({
		tag: 'iq',
		attrs: {
			id: deps.generateMessageTag(),
			type: 'get',
			xmlns: 'newsletter',
			to: S_WHATSAPP_NET
		},
		content: [{ tag: 'messages', attrs }]
	})

	const container = getBinaryNodeChild(raw, 'messages') ?? raw
	return { messages: parseNewsletterMessageRecords(container), raw }
}

/**
 * Fetch view/reaction counter updates for a channel's posts.
 *
 * This is the query newsletterFetchMessages sent before 1.1.6:
 * an IQ get to the channel with a `<message_updates count since?
 * after?>` child. `since` is a unix timestamp cursor and `after` a
 * server id cursor; zero/undefined cursors are omitted (sending
 * since="0" made the server leave the query unanswered live).
 */
export const fetchNewsletterMessageUpdates = async (
	jid: string,
	count: number,
	since: number | undefined,
	after: number | undefined,
	deps: NewsletterMessagesQueryDeps
): Promise<NewsletterFetchResult> => {
	const attrs: Record<string, string> = { count: count.toString() }
	if (since) {
		attrs.since = since.toString()
	}

	if (after) {
		attrs.after = after.toString()
	}

	const raw = await deps.query({
		tag: 'iq',
		attrs: {
			id: deps.generateMessageTag(),
			type: 'get',
			xmlns: 'newsletter',
			to: jid
		},
		content: [{ tag: 'message_updates', attrs }]
	})

	const container = getBinaryNodeChild(raw, 'message_updates') ?? raw
	return { messages: parseNewsletterMessageRecords(container), raw }
}
