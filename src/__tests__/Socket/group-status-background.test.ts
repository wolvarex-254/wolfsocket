import { generateWAMessageContent } from '../../Utils/messages.js'
import { wrapGroupStatusMessage } from '../../Utils/group-status.js'
import type { ILogger } from '../../Utils/logger.js'

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
} as ILogger

const upload = async () => {
	throw new Error('Text statuses must not upload media')
}

it('encodes personal status background and font', async () => {
	const message = await generateWAMessageContent(
		{ text: 'Personal status' },
		{
			logger,
			upload,
			backgroundColor: '#112233',
			font: 2
		}
	)
	expect(message.extendedTextMessage?.backgroundArgb).toBe(0xff112233)
	expect(message.extendedTextMessage?.font).toBe(2)
})

it('preserves background and font inside the group status wrapper', async () => {
	// sendGroupStatus aliases sendMessage(..., { groupStatus: true }), which
	// wraps the generated content with wrapGroupStatusMessage upstream.
	const content = await generateWAMessageContent(
		{ text: 'Group status' },
		{
			logger,
			upload,
			backgroundColor: '#445566',
			font: 3
		}
	)
	const wrapped = wrapGroupStatusMessage(content)
	const inner = wrapped.groupStatusMessageV2?.message
	expect(inner?.extendedTextMessage?.backgroundArgb).toBe(0xff445566)
	expect(inner?.extendedTextMessage?.font).toBe(3)
})
