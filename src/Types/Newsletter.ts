import type { proto } from 'protococktail'
import type { BinaryNode } from '../WABinary'

/**
 * One channel post record, as returned by newsletterFetchMessages,
 * newsletterFetchMessageUpdates and the 'newsletter.live-update' event.
 *
 * Wire shape (whatsmeow parseNewsletterMessages):
 *
 *   <message server_id="104" id="3EB0..." type="text" t="1797948757">
 *     <views_count count="12"/>
 *     <reactions><reaction code="🔥" count="3"/></reactions>
 *     <plaintext>proto.Message bytes</plaintext>
 *   </message>
 *
 * `serverId` is the small per-channel integer newsletterReactMessage
 * expects — not the client message `id`.
 */
export type NewsletterMessageRecord = {
	/** client message id, when the record carries one */
	id?: string
	/** server-assigned id (`server_id` attr) — use this for reactions/deletes */
	serverId?: string
	/** stanza type, e.g. 'text' */
	type?: string
	/** unix timestamp (seconds) from the `t` attr */
	messageTimestamp?: number
	/** view count, when the record carries <views_count> */
	views?: number
	/** reaction tallies, when the record carries <reactions> */
	reactions: { code: string; count: number }[]
	/** decoded proto.Message from <plaintext>, when present and decodable */
	message?: proto.IMessage
	/** the raw record node, for fields this parser does not surface */
	raw: BinaryNode
}

/** What newsletterFetchMessages / newsletterFetchMessageUpdates return. */
export type NewsletterFetchResult = {
	messages: NewsletterMessageRecord[]
	raw: BinaryNode
}

/** Payload of the 'newsletter.live-update' event. */
export type NewsletterLiveUpdate = {
	/** channel JID the update came from */
	id: string
	messages: NewsletterMessageRecord[]
}
