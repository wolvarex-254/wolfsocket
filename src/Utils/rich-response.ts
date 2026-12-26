import type { proto } from 'protococktail'

export type MarkdownTableOptions = {
	title?: string
}

const splitRow = (line: string) => {
	let value = line.trim()
	if (value.startsWith('|')) value = value.slice(1)
	if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1)

	const cells: string[] = []
	let cell = ''
	let escaped = false
	for (const character of value) {
		if (escaped) {
			cell += character
			escaped = false
		} else if (character === '\\') {
			escaped = true
		} else if (character === '|') {
			cells.push(cell.trim())
			cell = ''
		} else {
			cell += character
		}
	}
	if (escaped) cell += '\\'
	cells.push(cell.trim())
	return cells
}

const isSeparatorRow = (line: string) => {
	const cells = splitRow(line)
	return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

/**
 * Converts Markdown pipe tables and surrounding prose into WhatsApp native
 * AI rich-response submessages. Multiple tables in one response are supported.
 */
export const parseMarkdownTables = (
	markdown: string,
	options: MarkdownTableOptions = {}
): proto.IAIRichResponseSubMessage[] => {
	if (typeof markdown !== 'string' || !markdown.trim()) {
		throw new TypeError('markdown must be a non-empty string')
	}

	const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
	const submessages: proto.IAIRichResponseSubMessage[] = []
	let prose: string[] = []
	let tableCount = 0

	const flushProse = () => {
		const messageText = prose.join('\n').trim()
		if (messageText) submessages.push({ messageType: 2, messageText })
		prose = []
	}

	for (let index = 0; index < lines.length; ) {
		const header = lines[index]!
		const separator = lines[index + 1]
		if (header.includes('|') && separator !== undefined && isSeparatorRow(separator)) {
			flushProse()
			const rows: Array<{ items: string[]; isHeading: boolean }> = [
				{ items: splitRow(header), isHeading: true }
			]
			index += 2
			while (index < lines.length && lines[index]!.includes('|') && lines[index]!.trim()) {
				rows.push({ items: splitRow(lines[index]!), isHeading: false })
				index += 1
			}

			const width = rows[0]!.items.length
			if (width < 2 || rows.some(row => row.items.length !== width)) {
				throw new Error('Markdown table rows must contain the same number of columns')
			}

			submessages.push({
				messageType: 4,
				tableMetadata: {
					title: tableCount === 0 ? options.title : undefined,
					rows
				}
			})
			tableCount += 1
			continue
		}

		prose.push(header)
		index += 1
	}

	flushProse()
	return submessages
}

const richResponseEnvelope = (
	submessages: proto.IAIRichResponseSubMessage[]
): proto.IAIRichResponseMessage => ({
	messageType: 1,
	submessages,
	contextInfo: {
		forwardingScore: 1,
		isForwarded: true,
		forwardedAiBotMessageInfo: { botJid: '867051314767696@bot' },
		forwardOrigin: 4
	}
})

/** Build the native rich-response payload used by WhatsApp's table renderer. */
export const markdownToAIRichResponse = (
	markdown: string,
	options: MarkdownTableOptions = {}
): proto.IAIRichResponseMessage => richResponseEnvelope(parseMarkdownTables(markdown, options))

const MARKDOWN_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g

/**
 * Build a rich-response text payload whose Markdown links
 * (`[ProwlPay](https://prowlpay.co.ke)`) WhatsApp's AI renderer shows as
 * blue clickable text. ExtendedTextMessage has no inline-link entity, so a
 * normal text message can only auto-link a visible URL; this reuses the
 * bot-forwarded rich-response envelope the table renderer already sends.
 * Rendering from a normal number is client-gated and must be phone-tested.
 */
export const linkedTextToAIRichResponse = (text: string): proto.IAIRichResponseMessage => {
	if (typeof text !== 'string' || !text.trim()) {
		throw new TypeError('linkedText must be a non-empty string')
	}

	const links = [...text.matchAll(MARKDOWN_LINK)]
	if (!links.length) {
		throw new TypeError('linkedText must contain a Markdown link like [ProwlPay](https://prowlpay.co.ke)')
	}

	for (const [, , url] of links) {
		// throws on a malformed URL instead of sending a dead link
		new URL(url!)
	}

	return richResponseEnvelope([{ messageType: 2, messageText: text }])
}
