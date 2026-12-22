import { USyncQuery, USyncTextStatusProtocol, USyncUser } from '../../WAUSync'

describe('USyncTextStatusProtocol', () => {
	const protocol = new USyncTextStatusProtocol()

	it('queries with a text_status element', () => {
		expect(protocol.name).toBe('text_status')
		expect(protocol.getQueryElement()).toEqual({ tag: 'text_status', attrs: {} })
		expect(protocol.getUserElement()).toBeNull()
	})

	it('reads the live node shape: text in attrs, empty content', () => {
		// exact shape returned by the server 2026-12-22
		expect(
			protocol.parser({
				tag: 'text_status',
				attrs: {
					text: 'wolfsocket 1.1.5 probe 🐺',
					ephemeral_duration_sec: '-1',
					last_update_time: '1797946739'
				},
				content: ''
			})
		).toEqual({ text: 'wolfsocket 1.1.5 probe 🐺', setAt: new Date(1797946739 * 1000) })
	})

	it('derives expiry from a positive ephemeral duration', () => {
		expect(
			protocol.parser({
				tag: 'text_status',
				attrs: { text: 'Listening', ephemeral_duration_sec: '3600', last_update_time: '1797946739' },
				content: ''
			})
		).toEqual({
			text: 'Listening',
			setAt: new Date(1797946739 * 1000),
			expiresAt: new Date((1797946739 + 3600) * 1000)
		})
	})

	it('reads a text status sent as raw bytes, with set time', () => {
		expect(
			protocol.parser({ tag: 'text_status', attrs: { t: '1766000000' }, content: Buffer.from('Listening') })
		).toEqual({ text: 'Listening', setAt: new Date(1766000000 * 1000) })
	})

	it('reads a text status sent as a string', () => {
		expect(protocol.parser({ tag: 'text_status', attrs: {}, content: 'Listening' })).toEqual({ text: 'Listening' })
	})

	it('returns null text for an unset status', () => {
		expect(protocol.parser({ tag: 'text_status', attrs: {} })).toEqual({ text: null })
		expect(protocol.parser({ tag: 'text_status', attrs: { code: '401' }, content: Buffer.alloc(0) })).toEqual({
			text: null
		})
	})

	it('ignores other protocol nodes', () => {
		expect(protocol.parser({ tag: 'status', attrs: {}, content: Buffer.from('About') })).toBeUndefined()
	})

	it('parses through USyncQuery under the text_status key', () => {
		const query = new USyncQuery().withTextStatusProtocol().withUser(new USyncUser().withId('1@s.whatsapp.net'))
		const result = query.parseUSyncQueryResult({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'usync',
					attrs: {},
					content: [
						{
							tag: 'list',
							attrs: {},
							content: [
								{
									tag: 'user',
									attrs: { jid: '1@s.whatsapp.net' },
									content: [{ tag: 'text_status', attrs: {}, content: Buffer.from('Listening') }]
								}
							]
						}
					]
				}
			]
		})
		expect(result?.list).toEqual([{ id: '1@s.whatsapp.net', text_status: { text: 'Listening' } }])
	})
})
