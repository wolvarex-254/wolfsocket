import type { BinaryNode } from '../WABinary'
import { executeWMexQuery } from './mex'

// wolfsocket extras on top of upstream's username suite (chats layer).
// Core get/set/check/resolve now come from upstream; only the multi-check
// and recommendations MEX calls below have no upstream equivalent.
// WhatsApp rotates these GraphQL query_ids server-side, so they can go stale.
// Patch them at runtime with setUsernameQueryIds instead of waiting for a release.
export const USERNAME_QUERY_IDS = {
	CHECK_MULTI: '27134626522840286',
	GET_RECOMMENDATIONS: '26077456248616957'
}

export type UsernameQueryIds = typeof USERNAME_QUERY_IDS

export const USERNAME_CHECK_RESULT = {
	SUCCESS: 'SUCCESS',
	INVALID: 'INVALID'
} as const

export const USERNAME_SOURCE = {
	FB: 'FB',
	IG: 'IG',
	USER_INPUT: 'USER_INPUT',
	SUGGESTION: 'SUGGESTION'
} as const

export type UsernameSource = 'FB' | 'IG' | 'USER_INPUT' | 'SUGGESTION'

/** legacy wolfsocket shape returned by the checkUsername alias */
export type UsernameCheckResult = {
	available: boolean
	username: string
	session_id: string
	suggestions?: string[]
	rejectionReasons?: string[]
	suggestionsEligible?: boolean
}

export type SetUsernameOptions = {
	source?: UsernameSource
	sessionId?: string
	pin?: string
}

export type UsernameUser = {
	jid: string
	contact: boolean
}

export type UsernameDeps = {
	query: (node: BinaryNode) => Promise<BinaryNode>
	generateMessageTag: () => string
}

const mexQuery = <T>(
	variables: Record<string, unknown>,
	queryId: string,
	dataPath: string,
	deps: UsernameDeps
): Promise<T> => executeWMexQuery<T>(variables, queryId, dataPath, deps.query, deps.generateMessageTag)

/** Replace one or more username query IDs at runtime (they rotate server-side). */
export const setUsernameQueryIds = (ids: Partial<UsernameQueryIds>) => {
	Object.assign(USERNAME_QUERY_IDS, ids)
	return USERNAME_QUERY_IDS
}

/** Check several usernames at once. Returns the raw MEX payload. */
export const checkUsernameMulti = async (usernames: string[], deps: UsernameDeps): Promise<unknown> =>
	mexQuery({ usernames }, USERNAME_QUERY_IDS.CHECK_MULTI, 'xwa2_username_check_multi', deps)

/** Username suggestions for this account. */
export const getUsernameRecommendations = async (
	deps: UsernameDeps,
	source: UsernameSource | null = null
): Promise<unknown> => {
	const variables: Record<string, unknown> = {}
	if (source) {
		variables.source = source
	}

	return mexQuery(variables, USERNAME_QUERY_IDS.GET_RECOMMENDATIONS, 'xwa2_username_get_recommendations', deps)
}
