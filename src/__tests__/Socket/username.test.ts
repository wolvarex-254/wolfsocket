import {
	checkUsernameMulti,
	getUsernameRecommendations,
	setUsernameQueryIds,
	USERNAME_QUERY_IDS,
	type UsernameDeps
} from '../../Socket/username.js'
import type { BinaryNode } from '../../WABinary/index.js'

// Core username get/set/check/resolve is upstream's chats-layer suite in
// 1.1.2; wolfsocket keeps only the multi-check and recommendations MEX
// calls, which have no upstream equivalent.

const mexResult = (dataPath: string, payload: Record<string, unknown>): BinaryNode => ({
	tag: 'iq',
	attrs: {},
	content: [
		{
			tag: 'result',
			attrs: {},
			content: Buffer.from(JSON.stringify({ data: { [dataPath]: payload } }), 'utf-8')
		}
	]
})

const mockDeps = (handler: (node: BinaryNode) => BinaryNode): UsernameDeps => ({
	query: async (node: BinaryNode) => handler(node),
	generateMessageTag: () => 'test-tag'
})

const sentQuery = (node: BinaryNode) => {
	const queryNode = (node.content as BinaryNode[])[0]!
	const variables = JSON.parse((queryNode.content as Buffer).toString()).variables as Record<string, unknown>
	return { queryId: queryNode.attrs.query_id as string, variables }
}

it('checks several usernames at once', async () => {
	let seen: BinaryNode | undefined
	const deps = mockDeps(node => {
		seen = node
		return mexResult('xwa2_username_check_multi', { results: [] })
	})

	await checkUsernameMulti(['one_name', 'two_name'], deps)
	const sent = sentQuery(seen!)
	expect(sent.queryId).toBe(USERNAME_QUERY_IDS.CHECK_MULTI)
	expect(sent.variables.usernames).toEqual(['one_name', 'two_name'])
})

it('fetches username recommendations with an optional source', async () => {
	let seen: BinaryNode | undefined
	const deps = mockDeps(node => {
		seen = node
		return mexResult('xwa2_username_get_recommendations', { suggestions: ['wolf_name'] })
	})

	await getUsernameRecommendations(deps, 'USER_INPUT')
	const sent = sentQuery(seen!)
	expect(sent.queryId).toBe(USERNAME_QUERY_IDS.GET_RECOMMENDATIONS)
	expect(sent.variables.source).toBe('USER_INPUT')
})

it('patches query ids at runtime', () => {
	const original = USERNAME_QUERY_IDS.CHECK_MULTI
	setUsernameQueryIds({ CHECK_MULTI: '999' })
	expect(USERNAME_QUERY_IDS.CHECK_MULTI).toBe('999')
	setUsernameQueryIds({ CHECK_MULTI: original })
})
