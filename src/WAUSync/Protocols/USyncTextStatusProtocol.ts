import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode } from '../../WABinary'

export type TextStatusData = {
	/** the MEX text-status text, or null when none is set */
	text: string | null
	/** when the text status was set, when the server reports it */
	setAt?: Date
	/** emoji attached to the text status, when the server reports one */
	emoji?: string
	/** when the text status expires, when the server reports an expiry */
	expiresAt?: Date
}

/**
 * Reads the MEX text-status store (`xwa2_update_text_status` writes it) over
 * USync. This is a different store from the legacy About that
 * {@link USyncStatusProtocol} reads: live checks (2026-12-22) confirmed a
 * MEX-only update lands here while the legacy store — the one phones show as
 * About — stays untouched, which is why `updateProfileStatus` writes both.
 */
export class USyncTextStatusProtocol implements USyncQueryProtocol {
	name = 'text_status'

	getQueryElement(): BinaryNode {
		return {
			tag: 'text_status',
			attrs: {}
		}
	}

	getUserElement(): null {
		return null
	}

	parser(node: BinaryNode): TextStatusData | undefined {
		if (node.tag !== 'text_status') {
			return undefined
		}

		assertNodeErrorFree(node)
		// the decoder returns raw text as a Buffer; an unset status comes back
		// empty or with code 401, like the legacy status protocol
		const raw =
			node.content instanceof Uint8Array
				? Buffer.from(node.content).toString('utf-8')
				: typeof node.content === 'string'
					? node.content
					: ''
		const data: TextStatusData = { text: raw || null }
		if (node.attrs.t) {
			data.setAt = new Date(+node.attrs.t * 1000)
		}

		if (node.attrs.emoji) {
			data.emoji = node.attrs.emoji
		}

		const expiry = node.attrs.expiry ?? node.attrs.expires_at ?? node.attrs.ephemeral_expiry
		if (expiry) {
			data.expiresAt = new Date(+expiry * 1000)
		}

		return data
	}
}
