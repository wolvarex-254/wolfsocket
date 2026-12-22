import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CACHE_TTLS, WA_DEFAULT_EPHEMERAL } from '../Defaults'
import type {
	AnyMessageContent,
	ChannelStatus,
	MediaConnInfo,
	MessageReceiptType,
	MessageRelayOptions,
	MiscMessageGenerationOptions,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../Types'
import type { PaymentInviteOptions, RequestPaymentOptions, SendPaymentOptions } from '../Types/Payment'
import type { SpamReportOptions, SpamReportResult, SpamReportTargetResult } from '../Types/Report'
import { SPAM_FLOWS, SPAM_REPORT_REASONS } from '../Types/Report'
import type { StickerPack } from '../Types/StickerPack'
import type { SetUsernameOptions, UsernameSource } from '../Types/Username'
import type { ChatThemeOptions } from '../Utils/chat-theme'
import {
	clearChatTheme,
	resetDirectChatWallpaper,
	resetGroupWallpaper,
	setDirectChatColorScheme,
	setDirectChatWallpaper,
	setGroupColorScheme,
	setGroupWallpaper
} from '../Utils/chat-theme'
import {
	aggregateMessageKeysNotFromMe,
	assertMediaContent,
	assertMeId,
	bindWaitForEvent,
	decryptMediaRetryData,
	DEF_MEDIA_HOST,
	encodeNewsletterMessage,
	encodeSignedDeviceIdentity,
	encodeWAMessage,
	encryptMediaRetryRequest,
	encryptPollVote,
	extractDeviceJids,
	generateMessageIDV2,
	generateParticipantHashV2,
	generateWAMessage,
	getKeyAuthor,
	getStatusCodeForMediaRetry,
	getUrlFromDirectPath,
	getWAUploadToServer,
	isViewOnceMessage,
	MessageRetryManager,
	normalizeMessageContent,
	parseAndInjectE2ESessions,
	sha256,
	shouldIncludeBizBinaryNode,
	unixTimestampSeconds
} from '../Utils'
import { getUrlInfo } from '../Utils/link-preview'
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils'
import {
	buildMergedTcTokenIndexWrite,
	isTcTokenExpired,
	resolveIssuanceJid,
	resolveTcTokenJid,
	shouldSendNewTcToken,
	storeTcTokensFromIqResult
} from '../Utils/tc-token-utils'
import {
	areJidsSameUser,
	type BinaryNode,
	type BinaryNodeAttributes,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	getBizBinaryNode,
	isHostedLidUser,
	isHostedPnUser,
	isJidBot,
	isJidGroup,
	isJidMetaAI,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	type JidWithDevice,
	PSA_WID,
	S_WHATSAPP_NET
} from '../WABinary'
import { USyncQuery, USyncUser } from '../WAUSync'
import {
	CHANNEL_STATUS_ECHO_TIMEOUT_MS,
	type ChannelStatusContent,
	type ChannelStatusFetchOptions,
	type ChannelStatusOptions,
	type NewsletterStatusSent,
	fetchChannelStatusResponses,
	fetchChannelStatuses,
	reactChannelStatus,
	revokeChannelStatus,
	sendChannelStatus,
	sendChannelStatusViewReceipt,
	type ChannelStatusResponsesOptions,
	type ChannelStatusResponsesResult
} from './channelStatus.js'
import { newsletterSendPollVote as sendNewsletterPollVote } from './channelPollVote.js'
import {
	cancelChannelPost,
	fetchChannelScheduledPosts,
	rescheduleChannelPost,
	scheduleChannelPost,
	sendChannelPostNow,
	type ChannelScheduleFetchOptions,
	type ChannelScheduleOptions
} from './channelSchedule.js'
import {
	newsletterDirectoryList as listNewsletterDirectory,
	newsletterDirectorySearch as searchNewsletterDirectory,
	type NewsletterDirectoryListOptions,
	type NewsletterDirectorySearchOptions
} from './newsletterDirectory.js'
import { type GroupHistoryDeps, type SendGroupHistoryOptions, sendGroupHistory } from './groupHistory.js'
import { type GroupStatusOptions, sendGroupStatus } from './groupStatus.js'
import { makeNewsletterSocket } from './newsletter'
import {
	cancelPaymentRequest,
	declinePaymentRequest,
	requestPayment,
	sendPayment,
	sendPaymentInvite
} from './payment.js'
import {
	reportAndBlock,
	reportChannelStatus,
	reportContact,
	reportEvent,
	reportGroup,
	reportNewsletter,
	reportSpam,
	reportStatus,
	reportTarget
} from './report.js'
import { sendStickerPack } from './stickerPack.js'
import {
	checkUsername,
	checkUsernameMulti,
	deleteUsername,
	fetchContactUsernames,
	findUserByUsername,
	getMyUsername,
	getUsernameRecommendations,
	setUsername,
	setUsernamePin,
	setUsernameQueryIds,
	USERNAME_CHECK_RESULT,
	USERNAME_QUERY_IDS,
	USERNAME_SOURCE,
	type UsernameQueryIds
} from './username.js'

/**
 * Whether a device JID is one of our own devices. A LID device is compared with
 * our LID and any other device with our PN: areJidsSameUser compares only the
 * user part, and a PN can share its digits with our LID.
 */
export const isOwnDeviceJid = (jid: string, meId: string, meLid: string | undefined) =>
	isLidUser(jid) || isHostedLidUser(jid) ? !!meLid && areJidsSameUser(jid, meLid) : areJidsSameUser(jid, meId)

/**
 * Stanza addressing for a resend to a single device (a retry). A resend to one
 * of our own devices must name the chat as `recipient`; that device is
 * addressed by LID as well as by PN, as handleReceipt already assumes.
 */
export const buildRetryResendAddressing = (
	destinationJid: string,
	participantJid: string,
	meId: string,
	meLid: string | undefined
): BinaryNodeAttributes => {
	if (isJidGroup(destinationJid)) {
		return { to: destinationJid, participant: participantJid }
	}

	if (isOwnDeviceJid(participantJid, meId, meLid)) {
		return { to: participantJid, recipient: destinationJid }
	}

	return { to: participantJid }
}

/**
 * Add the close-friends audience marker to status content.
 * Any contextInfo already on the content (e.g. mentions) is kept.
 * Exported for testing; the socket wrapper is
 * sendCloseFriendsStatus.
 */
export const closeFriendsStatusContent = (content: AnyMessageContent): AnyMessageContent => {
	const existing = 'contextInfo' in content ? content.contextInfo : undefined
	return {
		...content,
		contextInfo: {
			...existing,
			statusAudienceMetadata: {
				audienceType: proto.ContextInfo.StatusAudienceMetadata.AudienceType.CLOSE_FRIENDS
			}
		}
	} as AnyMessageContent
}

/**
 * Build the receipt key used to mark a status as viewed.
 * The key is read as someone else's message (fromMe: false) with
 * the status author as participant.
 * Exported for testing; the socket wrapper is markStatusViewed.
 */
export const buildStatusViewKey = (key: WAMessageKey, participant: string | undefined): WAMessageKey => ({
	...key,
	fromMe: false,
	participant
})

export const makeMessagesSocket = (config: SocketConfig) => {
	const {
		logger,
		linkPreviewImageThumbnailWidth,
		generateHighQualityLinkPreview,
		options: httpRequestOptions,
		patchMessageBeforeSending,
		cachedGroupMetadata,
		enableRecentMessageCache,
		maxMsgRetryCount,
		getMessage
	} = config
	const sock = makeNewsletterSocket(config)
	const {
		ev,
		authState,
		messageMutex,
		signalRepository,
		upsertMessage,
		query,
		generateMessageTag,
		fetchPrivacySettings,
		sendNode,
		groupMetadata,
		groupToggleEphemeral,
		registerSocketEndHandler
	} = sock

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)

	/**
	 * Set of tctoken storage JIDs with a fire-and-forget `issuePrivacyTokens` IQ in flight.
	 * Prevents duplicate IQs from rapid back-to-back sends before `senderTimestamp` persists.
	 * Entries are always removed in `.finally()`, so the set is bounded by concurrency.
	 */
	const inFlightTcTokenIssuance = new Set<string>()

	const userDevicesCache =
		config.userDevicesCache ||
		new NodeCache<JidWithDevice[]>({
			stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES, // 5 minutes
			useClones: false
		})
	/** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
	const devicesMutex = makeMutex()

	// Initialize message retry manager if enabled
	const messageRetryManager = enableRecentMessageCache ? new MessageRetryManager(logger, maxMsgRetryCount) : null

	// Prevent race conditions in Signal session encryption by user
	const encryptionMutex = makeKeyedMutex()

	let mediaConn: Promise<MediaConnInfo> | undefined
	/** Per-socket media host; updated whenever media_conn is fetched. Defaults to the public WhatsApp host. */
	let mediaHost: string = DEF_MEDIA_HOST
	const refreshMediaConn = async (forceGet = false): Promise<MediaConnInfo> => {
		const media = await mediaConn
		if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
			mediaConn = (async () => {
				const result = await query({
					tag: 'iq',
					attrs: {
						type: 'set',
						xmlns: 'w:m',
						to: S_WHATSAPP_NET
					},
					content: [{ tag: 'media_conn', attrs: {} }]
				})
				const mediaConnNode = getBinaryNodeChild(result, 'media_conn')!
				// TODO: explore full length of data that whatsapp provides
				const node: MediaConnInfo = {
					hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
						hostname: attrs.hostname!,
						maxContentLengthBytes: +attrs.maxContentLengthBytes!
					})),
					auth: mediaConnNode.attrs.auth!,
					ttl: +mediaConnNode.attrs.ttl!,
					fetchDate: new Date()
				}
				logger.debug('fetched media conn')
				if (node.hosts[0]) {
					mediaHost = node.hosts[0].hostname
				}

				return node
			})()
		}

		return mediaConn!
	}

	/**
	 * generic send receipt function
	 * used for receipts of phone call, read, delivery etc.
	 * */
	const sendReceipt = async (
		jid: string,
		participant: string | undefined,
		messageIds: string[],
		type: MessageReceiptType
	) => {
		if (!messageIds || messageIds.length === 0) {
			throw new Boom('missing ids in receipt')
		}

		const node: BinaryNode = {
			tag: 'receipt',
			attrs: {
				id: messageIds[0]!
			}
		}
		const isReadReceipt = type === 'read' || type === 'read-self'
		if (isReadReceipt) {
			node.attrs.t = unixTimestampSeconds().toString()
		}

		if (type === 'sender' && (isPnUser(jid) || isLidUser(jid))) {
			node.attrs.recipient = jid
			node.attrs.to = participant!
		} else {
			node.attrs.to = jid
			if (participant) {
				node.attrs.participant = participant
			}
		}

		if (type) {
			node.attrs.type = type
		}

		const remainingMessageIds = messageIds.slice(1)
		if (remainingMessageIds.length) {
			node.content = [
				{
					tag: 'list',
					attrs: {},
					content: remainingMessageIds.map(id => ({
						tag: 'item',
						attrs: { id }
					}))
				}
			]
		}

		logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages')
		await sendNode(node)
	}

	/** Correctly bulk send receipts to multiple chats, participants */
	const sendReceipts = async (keys: WAMessageKey[], type: MessageReceiptType) => {
		const recps = aggregateMessageKeysNotFromMe(keys)
		for (const { jid, participant, messageIds } of recps) {
			await sendReceipt(jid, participant, messageIds, type)
		}
	}

	/** Bulk read messages. Keys can be from different chats & participants */
	const readMessages = async (keys: WAMessageKey[]) => {
		const privacySettings = await fetchPrivacySettings()
		// based on privacy settings, we have to change the read type
		const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self'
		await sendReceipts(keys, readType)
	}

	/** Device info with wire JID */
	type DeviceWithJid = JidWithDevice & {
		jid: string
	}

	/** Fetch all the devices we've to send a message to */
	const getUSyncDevices = async (
		jids: string[],
		useCache: boolean,
		ignoreZeroDevices: boolean
	): Promise<DeviceWithJid[]> => {
		const deviceResults: DeviceWithJid[] = []

		if (!useCache) {
			logger.debug('not using cache for devices')
		}

		const toFetch: string[] = []

		const jidsWithUser = jids
			.map(jid => {
				const decoded = jidDecode(jid)
				const user = decoded?.user
				const device = decoded?.device
				const isExplicitDevice = typeof device === 'number' && device >= 0

				if (isExplicitDevice && user) {
					deviceResults.push({
						user,
						device,
						jid
					})
					return null
				}

				jid = jidNormalizedUser(jid)
				return { jid, user }
			})
			.filter(jid => jid !== null)

		let mgetDevices: undefined | Record<string, FullJid[] | undefined>

		if (useCache && userDevicesCache.mget) {
			const usersToFetch = jidsWithUser.map(j => j?.user).filter(Boolean) as string[]
			mgetDevices = await userDevicesCache.mget(usersToFetch)
		}

		for (const { jid, user } of jidsWithUser) {
			if (useCache) {
				const devices =
					mgetDevices?.[user!] ||
					(userDevicesCache.mget ? undefined : ((await userDevicesCache.get(user!)) as FullJid[]))
				if (devices) {
					const devicesWithJid = devices.map(d => ({
						...d,
						jid: jidEncode(d.user, d.server, d.device)
					}))
					deviceResults.push(...devicesWithJid)

					logger.trace({ user }, 'using cache for devices')
				} else {
					toFetch.push(jid)
				}
			} else {
				toFetch.push(jid)
			}
		}

		if (!toFetch.length) {
			return deviceResults
		}

		const requestedLidUsers = new Set<string>()
		for (const jid of toFetch) {
			if (isLidUser(jid) || isHostedLidUser(jid)) {
				const user = jidDecode(jid)?.user
				if (user) requestedLidUsers.add(user)
			}
		}

		const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()

		for (const jid of toFetch) {
			query.withUser(new USyncUser().withId(jid)) // todo: investigate - the idea here is that <user> should have an inline lid field with the lid being the pn equivalent
		}

		const result = await sock.executeUSyncQuery(query)

		if (result) {
			// TODO: LID MAP this stuff (lid protocol will now return lid with devices)
			const lidResults = result.list.filter(a => !!a.lid)
			if (lidResults.length > 0) {
				logger.trace('Storing LID maps from device call')
				await signalRepository.lidMapping.storeLIDPNMappings(lidResults.map(a => ({ lid: a.lid as string, pn: a.id })))

				// Force-refresh sessions for newly mapped LIDs to align identity addressing
				try {
					const lids = lidResults.map(a => a.lid as string)
					if (lids.length) {
						await assertSessions(lids, true)
					}
				} catch (e) {
					logger.warn({ e, count: lidResults.length }, 'failed to assert sessions for newly mapped LIDs')
				}
			}

			const extracted = extractDeviceJids(
				result?.list,
				authState.creds.me!.id,
				authState.creds.me!.lid!,
				ignoreZeroDevices
			)
			const deviceMap: { [_: string]: FullJid[] } = {}

			for (const item of extracted) {
				deviceMap[item.user] = deviceMap[item.user] || []
				deviceMap[item.user]?.push(item)
			}

			// Process each user's devices as a group for bulk LID migration
			for (const [user, userDevices] of Object.entries(deviceMap)) {
				const isLidUser = requestedLidUsers.has(user)

				// Process all devices for this user
				for (const item of userDevices) {
					const finalJid = isLidUser
						? jidEncode(user, item.server, item.device)
						: jidEncode(item.user, item.server, item.device)

					deviceResults.push({
						...item,
						jid: finalJid
					})

					logger.debug(
						{
							user: item.user,
							device: item.device,
							finalJid,
							usedLid: isLidUser
						},
						'Processed device with LID priority'
					)
				}
			}

			await devicesMutex.mutex(async () => {
				if (userDevicesCache.mset) {
					// if the cache supports mset, we can set all devices in one go
					await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })))
				} else {
					for (const key in deviceMap) {
						if (deviceMap[key]) await userDevicesCache.set(key, deviceMap[key])
					}
				}
			})

			const userDeviceUpdates: { [userId: string]: string[] } = {}
			for (const [userId, devices] of Object.entries(deviceMap)) {
				if (devices && devices.length > 0) {
					userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0')
				}
			}

			if (Object.keys(userDeviceUpdates).length > 0) {
				try {
					await authState.keys.set({ 'device-list': userDeviceUpdates })
					logger.debug(
						{ userCount: Object.keys(userDeviceUpdates).length },
						'stored user device lists for bulk migration'
					)
				} catch (error) {
					logger.warn({ error }, 'failed to store user device lists')
				}
			}
		}

		return deviceResults
	}

	/**
	 * Update Member Label
	 */
	const updateMemberLabel = (jid: string, memberLabel: string) => {
		return relayMessage(
			jid,
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: {
						label: memberLabel?.slice(0, 30),
						labelTimestamp: unixTimestampSeconds()
					}
				}
			},
			{
				additionalNodes: [
					{
						tag: 'meta',
						attrs: {
							tag_reason: 'user_update',
							appdata: 'member_tag'
						},
						content: undefined
					}
				]
			}
		)
	}

	const assertSessions = async (jids: string[], force?: boolean) => {
		let didFetchNewSession = false
		const uniqueJids = [...new Set(jids)]
		const jidsRequiringFetch: string[] = []

		logger.debug({ jids }, 'assertSessions call with jids')

		for (const jid of uniqueJids) {
			if (!force) {
				const sessionValidation = await signalRepository.validateSession(jid)
				if (sessionValidation.exists) {
					continue
				}
			}

			jidsRequiringFetch.push(jid)
		}

		if (jidsRequiringFetch.length) {
			// LID if mapped, otherwise original
			const wireJids = [
				...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid)),
				...(
					(await signalRepository.lidMapping.getLIDsForPNs(
						jidsRequiringFetch.filter(jid => !!isPnUser(jid) || !!isHostedPnUser(jid))
					)) || []
				).map(a => a.lid)
			]

			logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions')
			const result = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'encrypt',
					type: 'get',
					to: S_WHATSAPP_NET
				},
				content: [
					{
						tag: 'key',
						attrs: {},
						content: wireJids.map(jid => {
							const attrs: { [key: string]: string } = { jid }
							if (force) attrs.reason = 'identity'
							return { tag: 'user', attrs }
						})
					}
				]
			})
			await parseAndInjectE2ESessions(result, signalRepository)
			didFetchNewSession = true
		}

		return didFetchNewSession
	}

	/**
	 * Fetches the missing sessions before a fan-out without failing the send when WhatsApp refuses the keys of
	 * some devices (a removed companion still in the device cache gets an <error> in its <user>). Like
	 * WAWebSendMsgCreateFanoutStanza, which logs a failed ensureE2ESessions and goes on, devices left without a
	 * session fail to encrypt and are dropped from the fan-out. Returns the fetch error, so a send that then
	 * reaches no device fails with it.
	 * (Upstream Baileys 8cdd0471, v7.2.1.)
	 */
	const assertSessionsForSend = async (jids: string[]) => {
		try {
			await assertSessions(jids)
			return undefined
		} catch (err) {
			logger.warn({ err, count: jids.length }, 'could not fetch every session, sending to the devices that have one')
			return err
		}
	}

	const sendPeerMessage = async (protocolMessage: proto.IMessage['protocolMessage']): Promise<string> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		const meJid = jidNormalizedUser(authState.creds.me.id)

		// On-demand history sync must carry privacy_sensitive: '1' or the
		// server drops the request silently (upstream #2853).
		const isHistorySync =
			protocolMessage?.peerDataOperationRequestMessage?.peerDataOperationRequestType ===
			proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND

		const msgId = await relayMessage(meJid, { protocolMessage }, {
			additionalAttributes: {
				category: 'peer',

				push_priority: 'high_force',
				...(isHistorySync ? { privacy_sensitive: '1' } : {})
			},
			additionalNodes: [
				{
					tag: 'meta',
					attrs: { appdata: 'default' }
				}
			]
		})

		return msgId
	}

	const sendPeerDataOperationMessage = async (
		pdoMessage: proto.Message.IPeerDataOperationRequestMessage
	): Promise<string> => {
		return sendPeerMessage({
			peerDataOperationRequestMessage: pdoMessage,
			type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
		})
	}

	// Ask the phone (primary device) to share app-state sync keys we are
	// missing, e.g. the rotated key the server now encrypts chat state with.
	// Mirrors whatsmeow's requestAppStateKeys: a peer protocol message of
	// type APP_STATE_SYNC_KEY_REQUEST, sent to our own JID. The phone is
	// expected to answer with an APP_STATE_SYNC_KEY_SHARE, which Baileys
	// already handles in process-message.ts (stores the key, emits
	// creds.update with myAppStateKeyId). Whatsmeow throttles this to one
	// request per key per 24h; callers should do the same. Unproven whether
	// the phone answers for a rotated key on an imported (non-linked) session.
	const requestAppStateSyncKey = async (keyIds: string[]): Promise<string> => {
		if (!keyIds?.length) {
			throw new Boom('At least one app state sync key ID is required', { statusCode: 400 })
		}

		const msgId = await sendPeerMessage({
			type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
			appStateSyncKeyRequest: {
				keyIds: keyIds.map(keyId => ({ keyId: Buffer.from(keyId, 'base64') }))
			}
		})

		logger.info({ keyIds, msgId }, 'requested app state sync keys from phone')
		return msgId
	}

	const createParticipantNodes = async (
		recipientJids: string[],
		message: proto.IMessage,
		extraAttrs?: BinaryNode['attrs'],
		dsmMessage?: proto.IMessage
	) => {
		if (!recipientJids.length) {
			return { nodes: [] as BinaryNode[], shouldIncludeDeviceIdentity: false }
		}

		const patched = await patchMessageBeforeSending(message, recipientJids)
		const patchedMessages = Array.isArray(patched)
			? patched
			: recipientJids.map(jid => ({ recipientJid: jid, message: patched }))

		let shouldIncludeDeviceIdentity = false
		const meId = authState.creds.me!.id
		const meLid = authState.creds.me?.lid
		const meLidUser = meLid ? jidDecode(meLid)?.user : null

		const encryptionPromises = (patchedMessages as any).map(
			async ({ recipientJid: jid, message: patchedMessage }: any) => {
				try {
					if (!jid) return null

					let msgToEncrypt = patchedMessage

					if (dsmMessage) {
						const { user: targetUser } = jidDecode(jid)!
						const { user: ownPnUser } = jidDecode(meId)!
						const ownLidUser = meLidUser

						const isOwnUser = targetUser === ownPnUser || (ownLidUser && targetUser === ownLidUser)
						const isExactSenderDevice = jid === meId || (meLid && jid === meLid)

						if (isOwnUser && !isExactSenderDevice) {
							msgToEncrypt = dsmMessage
							logger.debug({ jid, targetUser }, 'Using DSM for own device')
						}
					}

					const bytes = encodeWAMessage(msgToEncrypt)
					const mutexKey = jid

					const node = await encryptionMutex.mutex(mutexKey, async () => {
						const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes })

						if (type === 'pkmsg') {
							shouldIncludeDeviceIdentity = true
						}

						return {
							tag: 'to',
							attrs: { jid },
							content: [
								{
									tag: 'enc',
									attrs: { v: '2', type, ...(extraAttrs || {}) },
									content: ciphertext
								}
							]
						}
					})

					return node
				} catch (err) {
					logger.error({ jid, err }, 'Failed to encrypt for recipient')
					return null
				}
			}
		)

		const nodes = (await Promise.all(encryptionPromises)).filter(node => node !== null) as BinaryNode[]

		if (recipientJids.length > 0 && nodes.length === 0) {
			throw new Boom('All encryptions failed', { statusCode: 500 })
		}

		return { nodes, shouldIncludeDeviceIdentity }
	}

	const relayMessage = async (
		jid: string,
		message: proto.IMessage,
		{
			messageId: msgId,
			participant,
			additionalAttributes,
			additionalNodes,
			useUserDevicesCache,
			useCachedGroupMetadata,
			statusJidList,
			addBizAttributes
		}: MessageRelayOptions
	) => {
		const meId = assertMeId(authState.creds)
		const meLid = authState.creds.me?.lid
		const isRetryResend = Boolean(participant?.jid)
		let shouldIncludeDeviceIdentity = isRetryResend
		const statusJid = 'status@broadcast'

		const { user, server } = jidDecode(jid)!
		const isGroup = server === 'g.us'
		const isStatus = jid === statusJid
		const isLid = server === 'lid'
		const isNewsletter = server === 'newsletter'
		const isGroupOrStatus = isGroup || isStatus
		const finalJid = jid

		msgId = msgId || generateMessageIDV2(meId)
		useUserDevicesCache = useUserDevicesCache !== false
		useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus

		const participants: BinaryNode[] = []
		const destinationJid = !isStatus ? finalJid : statusJid
		const binaryNodeContent: BinaryNode[] = []
		const devices: DeviceWithJid[] = []
		let reportingMessage: proto.IMessage | undefined

		const meMsg: proto.IMessage = {
			deviceSentMessage: {
				destinationJid,
				message
			},
			messageContextInfo: message.messageContextInfo
		}

		const extraAttrs: BinaryNodeAttributes = {}

		// a retry resend is encrypted once, in the dedicated retry block below;
		// adding the participant to the regular fan-out would encrypt it twice (479)
		if (participant && !isGroup && !isStatus) {
			additionalAttributes = { ...additionalAttributes, device_fanout: 'false' }
		}

		await authState.keys.transaction(async () => {
			const normalized = normalizeMessageContent(message) || message
			// A chat theme setting is not media, but the server only
			// applies it when the stanza carries mediatype 'chat_theme'
			// (plogme's relayMessage does the same).
			const isChatTheme = normalized.protocolMessage?.type === proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING
			const mediaType = isChatTheme ? 'chat_theme' : getMediaType(normalized)
			if (mediaType) {
				extraAttrs['mediatype'] = mediaType
			}

			if (isNewsletter) {
				const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message
				const bytes = encodeNewsletterMessage(patched as proto.IMessage)
				binaryNodeContent.push({
					tag: 'plaintext',
					attrs: mediaType ? { mediatype: mediaType } : {},
					content: bytes
				})
				const stanza: BinaryNode = {
					tag: 'message',
					attrs: {
						to: jid,
						id: msgId,
						type: getMessageType(message),
						...(additionalAttributes || {})
					},
					content: binaryNodeContent
				}
				logger.debug({ msgId }, `sending newsletter message to ${jid}`)
				await sendNode(stanza)
				return
			}

			if (normalizeMessageContent(message)?.pinInChatMessage || normalizeMessageContent(message)?.reactionMessage || normalizeMessageContent(message)?.pollUpdateMessage) {
				extraAttrs['decrypt-fail'] = 'hide' // todo: expand for reactions and other types
			}

			if (isGroupOrStatus && !isRetryResend) {
				const [groupData, senderKeyMap] = await Promise.all([
					(async () => {
						let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined // todo: should we rely on the cache specially if the cache is outdated and the metadata has new fields?
						if (groupData && Array.isArray(groupData?.participants)) {
							logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata')
						} else if (!isStatus) {
							groupData = await groupMetadata(jid) // TODO: start storing group participant list + addr mode in Signal & stop relying on this
						}

						return groupData
					})(),
					(async () => {
						if (!participant && !isStatus) {
							// what if sender memory is less accurate than the cached metadata
							// on participant change in group, we should do sender memory manipulation
							const result = await authState.keys.get('sender-key-memory', [jid]) // TODO: check out what if the sender key memory doesn't include the LID stuff now?
							return result[jid] || {}
						}

						return {}
					})()
				])

				const participantsList = groupData ? groupData.participants.map(p => p.id) : []

				if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
					additionalAttributes = {
						...additionalAttributes,
						expiration: groupData.ephemeralDuration.toString()
					}
				}

				if (isStatus && statusJidList) {
					participantsList.push(...statusJidList)
				}

				const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false)
				devices.push(...additionalDevices)

				if (isGroup) {
					additionalAttributes = {
						...additionalAttributes,
						addressing_mode: groupData?.addressingMode || 'lid'
					}
				}

				const patched = await patchMessageBeforeSending(message)
				if (Array.isArray(patched)) {
					throw new Boom('Per-jid patching is not supported in groups')
				}

				const bytes = encodeWAMessage(patched)
				reportingMessage = patched
				const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid'
				const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId

				const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
					group: destinationJid,
					data: bytes,
					meId: groupSenderIdentity
				})

				const senderKeyRecipients: string[] = []
				for (const device of devices) {
					const deviceJid = device.jid
					const hasKey = !!senderKeyMap[deviceJid]
					if (
						(!hasKey || !!participant) &&
						!isHostedLidUser(deviceJid) &&
						!isHostedPnUser(deviceJid) &&
						device.device !== 99
					) {
						//todo: revamp all this logic
						// the goal is to follow with what I said above for each group, and instead of a true false map of ids, we can set an array full of those the app has already sent pkmsgs
						senderKeyRecipients.push(deviceJid)
					}
				}

				if (senderKeyRecipients.length) {
					logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key')

					const senderKeyMsg: proto.IMessage = {
						senderKeyDistributionMessage: {
							axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
							groupId: destinationJid
						}
					}

					const anyDeviceHasKey = devices.some(device => !!senderKeyMap[device.jid])
					const sessionError = await assertSessionsForSend(senderKeyRecipients)

					// devices that got no sender key stay out of sender-key-memory, so a later send keys them
					const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs).catch(
						(err: unknown) => {
							// with no device able to decrypt the skmsg, the send has failed
							if (!anyDeviceHasKey) {
								throw sessionError ?? err
							}

							logger.warn(
								{ err, count: senderKeyRecipients.length },
								'could not send the sender key to any new device'
							)
							return { nodes: [] as BinaryNode[], shouldIncludeDeviceIdentity: false }
						}
					)
					shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity

					participants.push(...result.nodes)
					// A prepared SKDM is tracked per device; failed encryptions must be retried on the next send.
					for (const { attrs } of result.nodes) {
						if (attrs.jid) {
							senderKeyMap[attrs.jid] = true
						}
					}
				}

				binaryNodeContent.push({
					tag: 'enc',
					attrs: { v: '2', type: 'skmsg', ...extraAttrs },
					content: ciphertext
				})

				await authState.keys.set({ 'sender-key-memory': { [jid]: senderKeyMap } })
			} else {
				// ADDRESSING CONSISTENCY: Match own identity to conversation context
				// TODO: investigate if this is true
				let ownId = meId
				if (isLid && meLid) {
					ownId = meLid
					logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation')
				} else {
					logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation')
				}

				const { user: ownUser } = jidDecode(ownId)!
				if (!participant) {
					const patchedForReporting = await patchMessageBeforeSending(message, [jid])
					reportingMessage = Array.isArray(patchedForReporting)
						? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
						: patchedForReporting
				}

				if (!isRetryResend) {
					const targetUserServer = isLid ? 'lid' : 's.whatsapp.net'
					devices.push({
						user,
						device: 0,
						jid: jidEncode(user, targetUserServer, 0) // rajeh, todo: this entire logic is convoluted and weird.
					})

					if (user !== ownUser) {
						const ownUserServer = isLid ? 'lid' : 's.whatsapp.net'
						const ownUserForAddressing = isLid && meLid ? jidDecode(meLid)!.user : jidDecode(meId)!.user

						devices.push({
							user: ownUserForAddressing,
							device: 0,
							jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
						})
					}

					if (additionalAttributes?.['category'] !== 'peer') {
						// Clear placeholders and enumerate actual devices
						devices.length = 0

						// Use conversation-appropriate sender identity
						const senderIdentity =
							isLid && meLid
								? jidEncode(jidDecode(meLid)?.user!, 'lid', undefined)
								: jidEncode(jidDecode(meId)?.user!, 's.whatsapp.net', undefined)

						// Enumerate devices for sender and target with consistent addressing
						const sessionDevices = await getUSyncDevices([senderIdentity, jid], true, false)
						devices.push(...sessionDevices)

						logger.debug(
							{
								deviceCount: devices.length,
								devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
							},
							'Device enumeration complete with unified addressing'
						)
					}
				}

				const allRecipients: string[] = []
				const meRecipients: string[] = []
				const otherRecipients: string[] = []
				const { user: mePnUser } = jidDecode(meId)!
				const { user: meLidUser } = meLid ? jidDecode(meLid)! : { user: null }

				for (const { user, jid } of devices) {
					const isExactSenderDevice = jid === meId || (meLid && jid === meLid)
					if (isExactSenderDevice) {
						logger.debug({ jid, meId, meLid }, 'Skipping exact sender device (whatsmeow pattern)')
						continue
					}

					// Check if this is our device (could match either PN or LID user)
					const isMe = user === mePnUser || user === meLidUser

					if (isMe) {
						meRecipients.push(jid)
					} else {
						otherRecipients.push(jid)
					}

					allRecipients.push(jid)
				}

				const sessionError = await assertSessionsForSend(allRecipients)

				const [
					{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 },
					{ nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }
				] = await Promise.all([
					// For own devices: use DSM if available (1:1 chats only)
					createParticipantNodes(meRecipients, meMsg || message, extraAttrs),
					createParticipantNodes(otherRecipients, message, extraAttrs, meMsg)
				]).catch((err: unknown) => {
					throw sessionError ?? err
				})
				participants.push(...meNodes)
				participants.push(...otherNodes)

				if (meRecipients.length > 0 || otherRecipients.length > 0) {
					extraAttrs['phash'] = generateParticipantHashV2([...meRecipients, ...otherRecipients])
				}

				shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2
			}

			if (isRetryResend) {
				const isMe = isOwnDeviceJid(participant!.jid, meId, meLid)

				let messageToSend = message
				if (isGroupOrStatus) {
					let groupSenderIdentity: string | undefined
					if (meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
						groupSenderIdentity = meLid
					} else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
						groupSenderIdentity = meId
					}

					if (groupSenderIdentity) {
						try {
							const skdm = await signalRepository.getSenderKeyDistributionMessage({
								group: destinationJid,
								meId: groupSenderIdentity
							})
							messageToSend = {
								...message,
								senderKeyDistributionMessage: {
									groupId: destinationJid,
									axolotlSenderKeyDistributionMessage: skdm
								}
							}
						} catch (err) {
							logger.warn({ err, jid: destinationJid }, 'failed to build SKDM for retry, sending without it')
						}
					}
				}

				const encodedMessageToSend = isMe
					? encodeWAMessage({
							deviceSentMessage: {
								destinationJid,
								message: messageToSend
							}
						})
					: encodeWAMessage(messageToSend)

				await assertSessions([participant!.jid])

				const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
					data: encodedMessageToSend,
					jid: participant!.jid
				})

				binaryNodeContent.push({
					tag: 'enc',
					attrs: {
						v: '2',
						type,
						count: participant!.count.toString()
					},
					content: encryptedContent
				})
			}

			if (participants.length) {
				if (additionalAttributes?.['category'] === 'peer') {
					const peerNode = participants[0]?.content?.[0] as BinaryNode
					if (peerNode) {
						binaryNodeContent.push(peerNode) // push only enc
					}
				} else {
					binaryNodeContent.push({
						tag: 'participants',
						attrs: {},

						content: participants
					})
				}
			}

			const stanza: BinaryNode = {
				tag: 'message',
				attrs: {
					id: msgId,
					to: destinationJid,
					type: getMessageType(message),
					...(additionalAttributes || {})
				},
				content: binaryNodeContent
			}

			// if the participant to send to is explicitly specified (generally retry recp)
			// ensure the message is only sent to that person
			// if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
			if (participant) {
				Object.assign(stanza.attrs, buildRetryResendAddressing(destinationJid, participant.jid, meId, meLid))
			} else {
				stanza.attrs.to = destinationJid
			}

			if (shouldIncludeDeviceIdentity) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'device-identity',
					attrs: {},
					content: encodeSignedDeviceIdentity(authState.creds.account!, true)
				})

				logger.debug({ jid }, 'adding device identity')
			}

			// WA Web marks view once sends at the stanza level too, not just in the
			// protobuf wrapper. Adding it here also covers retry resends.
			if (isViewOnceMessage(message)) {
				;(stanza.content as BinaryNode[]).push({ tag: 'meta', attrs: { view_once: 'true' } })
			}

			if (
				!isNewsletter &&
				!isRetryResend &&
				reportingMessage?.messageContextInfo?.messageSecret &&
				shouldIncludeReportingToken(reportingMessage)
			) {
				try {
					const encoded = encodeWAMessage(reportingMessage)
					const reportingKey: WAMessageKey = {
						id: msgId,
						fromMe: true,
						remoteJid: destinationJid,
						participant: participant?.jid
					}
					const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey)
					if (reportingNode) {
						;(stanza.content as BinaryNode[]).push(reportingNode)
						logger.trace({ jid }, 'added reporting token to message')
					}
				} catch (error: any) {
					logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token')
				}
			}

			// WA Web never attaches tctoken to peer (AppStateSync) messages — server rejects with 479
			const isPeerMessage = additionalAttributes?.['category'] === 'peer'
			const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage

			// Resolve destination to LID for tctoken storage — matches Signal session key pattern
			const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid
			const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {}
			const existingTokenEntry = contactTcTokenData[tcTokenJid]
			let tcTokenBuffer = existingTokenEntry?.token

			// Treat expired tokens the same as missing — clear from cache
			if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp)) {
				logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired, clearing')
				tcTokenBuffer = undefined
				// Preserve senderTimestamp so the fire-and-forget issuance dedupe survives cleanup.
				const cleared =
					existingTokenEntry?.senderTimestamp !== undefined
						? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
						: null
				try {
					await authState.keys.set({ tctoken: { [tcTokenJid]: cleared } })
				} catch (err: any) {
					logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup')
				}
			}

			if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'tctoken',
					attrs: {},
					content: tcTokenBuffer
				})
			}

			let alreadyHasBizNode = false
			if (additionalNodes && additionalNodes.length > 0) {
				;(stanza.content as BinaryNode[]).push(...additionalNodes)
				alreadyHasBizNode = !addBizAttributes && additionalNodes.some(node => node.tag === 'biz')
			}
			const normalizedMsg = normalizeMessageContent(message)
			// Biz binary node: required for buttons/list/template/native-flow
			// messages to render (and for the secureMetaServiceLabel biz shelf).
			if (
				normalizedMsg &&
				((!alreadyHasBizNode && shouldIncludeBizBinaryNode(normalizedMsg)) || addBizAttributes)
			) {
				;(stanza.content as BinaryNode[]).push(getBizBinaryNode(normalizedMsg))
			}

			logger.debug({ msgId }, `sending message to ${participants.length} devices`)

			await sendNode(stanza)

			// Fire-and-forget: issue our token to the contact AFTER message send.
			// WA Web skips protocol messages and PSA/bot contacts (TcTokenChatAction: isRegularUser)
			const isProtocolMsg = !!normalizeMessageContent(message)?.protocolMessage
			const isBotOrPSA = destinationJid === PSA_WID || isJidBot(destinationJid) || isJidMetaAI(destinationJid)
			if (
				is1on1Send &&
				!isProtocolMsg &&
				!isBotOrPSA &&
				shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) &&
				!inFlightTcTokenIssuance.has(tcTokenJid)
			) {
				inFlightTcTokenIssuance.add(tcTokenJid)
				const issueTimestamp = unixTimestampSeconds()
				const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
				resolveIssuanceJid(destinationJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID)
					.then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp))
					.then(async result => {
						await storeTcTokensFromIqResult({
							result,
							fallbackJid: tcTokenJid,
							keys: authState.keys,
							getLIDForPN
						})

						const currentData = await authState.keys.get('tctoken', [tcTokenJid])
						const currentEntry = currentData[tcTokenJid]
						const indexWrite = await buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid])
						await authState.keys.set({
							tctoken: {
								[tcTokenJid]: {
									token: Buffer.alloc(0),
									...currentEntry,
									senderTimestamp: issueTimestamp
								},
								...indexWrite
							}
						})
					})
					.catch(err => {
						logger.debug({ jid: destinationJid, err: err?.message }, 'fire-and-forget tctoken issuance failed')
					})
					.finally(() => {
						inFlightTcTokenIssuance.delete(tcTokenJid)
					})
			}

			// Add message to retry cache if enabled
			if (messageRetryManager && !participant) {
				messageRetryManager.addRecentMessage(destinationJid, msgId, message)
			}
		}, meId)

		return msgId
	}

	const getMessageType = (message: proto.IMessage) => {
		const normalizedMessage = normalizeMessageContent(message)
		if (!normalizedMessage) return 'text'

		// Chat theme settings travel as media-type stanzas with the
		// 'chat_theme' mediatype marker — without it the server drops
		// the setting silently (see relayMessage below).
		if (normalizedMessage.protocolMessage?.type === proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING) {
			return 'media'
		}

		if (normalizedMessage.reactionMessage || normalizedMessage.encReactionMessage) {
			return 'reaction'
		}

		if (
			normalizedMessage.pollCreationMessage ||
			normalizedMessage.pollCreationMessageV2 ||
			normalizedMessage.pollCreationMessageV3 ||
			normalizedMessage.pollUpdateMessage ||
			normalizedMessage.pollAddOptionMessage
		) {
			return 'poll'
		}

		if (normalizedMessage.eventMessage) {
			return 'event'
		}

		if (getMediaType(normalizedMessage) !== '') {
			return 'media'
		}

		return 'text'
	}

	const getMediaType = (message: proto.IMessage) => {
		if (message.imageMessage) {
			return 'image'
		} else if (message.videoMessage) {
			return message.videoMessage.gifPlayback ? 'gif' : 'video'
		} else if (message.audioMessage) {
			return message.audioMessage.ptt ? 'ptt' : 'audio'
		} else if (message.contactMessage) {
			return 'vcard'
		} else if (message.documentMessage) {
			return 'document'
		} else if (message.contactsArrayMessage) {
			return 'contact_array'
		} else if (message.liveLocationMessage) {
			return 'livelocation'
		} else if (message.stickerMessage) {
			return 'sticker'
		} else if (message.listMessage) {
			return 'list'
		} else if (message.listResponseMessage) {
			return 'list_response'
		} else if (message.buttonsResponseMessage) {
			return 'buttons_response'
		} else if (message.orderMessage) {
			return 'order'
		} else if (message.productMessage) {
			return 'product'
		} else if (message.interactiveResponseMessage) {
			return 'native_flow_response'
		} else if (message.groupInviteMessage) {
			return 'url'
		}

		return ''
	}

	const issuePrivacyTokens = async (jids: string[], timestamp?: number) => {
		const t = (timestamp ?? unixTimestampSeconds()).toString()
		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'privacy'
			},
			content: [
				{
					tag: 'tokens',
					attrs: {},
					content: jids.map(jid => ({
						tag: 'token',
						attrs: {
							jid: jidNormalizedUser(jid),
							t,
							type: 'trusted_contact'
						}
					}))
				}
			]
		})

		return result
	}

	const waUploadToServer = getWAUploadToServer(config, refreshMediaConn)

	const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update')

	registerSocketEndHandler(() => {
		if (!config.userDevicesCache && userDevicesCache.close) {
			userDevicesCache.close()
		}

		mediaConn = undefined
		if (messageRetryManager) {
			messageRetryManager.clear()
		}
	})

	const usernameDeps = {
		query,
		generateMessageTag,
		executeUSyncQuery: sock.executeUSyncQuery
	}

	const reportDeps = {
		query,
		meJid: authState.creds.me?.id,
		updateBlockStatus: sock.updateBlockStatus
	}

	const stickerPackDeps = {
		relayMessage,
		upload: waUploadToServer,
		userJid: authState.creds.me?.id,
		logger
	}

	const paymentDeps = {
		relayMessage,
		userJid: authState.creds.me?.id,
		meJid: authState.creds.me?.id
	}

	const chatThemeDeps = {
		relayMessage,
		waUploadToServer,
		logger,
		user: authState.creds.me
	}

	/**
	 * Delete a message for everyone (revoke) — it is removed for all
	 * participants. In a group, an admin can delete someone else's message.
	 */
	const deleteMessage = async (jid: string, key: WAMessageKey) => {
		const fullMsg = await generateWAMessage(
			jid,
			{ delete: key },
			{
				logger,
				userJid: authState.creds.me!.id,
				upload: waUploadToServer,
				messageId: generateMessageIDV2(sock.user?.id)
			}
		)
		await relayMessage(jid, fullMsg.message!, {
			messageId: fullMsg.key.id!,
			additionalAttributes: {
				// group + not the author => delete as an admin
				edit: isJidGroup(key.remoteJid as string) && !key.fromMe ? '8' : '7'
			}
		})
		if (config.emitOwnEvents) {
			process.nextTick(async () => {
				await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'))
			})
		}

		return fullMsg
	}

	const sendMessage = async (jid: string, content: AnyMessageContent, options: MiscMessageGenerationOptions = {}) => {
		const userJid = authState.creds.me!.id
		if (
			typeof content === 'object' &&
			'disappearingMessagesInChat' in content &&
			typeof content['disappearingMessagesInChat'] !== 'undefined' &&
			isJidGroup(jid)
		) {
			const { disappearingMessagesInChat } = content
			const value =
				typeof disappearingMessagesInChat === 'boolean'
					? disappearingMessagesInChat
						? WA_DEFAULT_EPHEMERAL
						: 0
					: disappearingMessagesInChat
			await groupToggleEphemeral(jid, value)
		} else {
			const fullMsg = await generateWAMessage(jid, content, {
				logger,
				userJid,
				getUrlInfo: text =>
					getUrlInfo(text, {
						thumbnailWidth: linkPreviewImageThumbnailWidth,
						fetchOpts: {
							timeout: 3_000,
							...(httpRequestOptions || {})
						},
						logger,
						uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
					}),
				//TODO: CACHE
				getProfilePicUrl: sock.profilePictureUrl,
				getCallLink: sock.createCallLink,
				upload: waUploadToServer,
				mediaCache: config.mediaCache,
				options: config.options,
				messageId: generateMessageIDV2(sock.user?.id),
				...options
			})
			const isEventMsg = 'event' in content && !!content.event
			const isDeleteMsg = 'delete' in content && !!content.delete
			const isEditMsg = 'edit' in content && !!content.edit
			const isPinMsg = 'pin' in content && !!content.pin
			const isPollMessage = 'poll' in content && !!content.poll
			const additionalAttributes: BinaryNodeAttributes = {}
			const additionalNodes: BinaryNode[] = []
			// required for delete
			if (isDeleteMsg) {
				// if the chat is a group, and I am not the author, then delete the message as an admin
				if (isJidGroup(content.delete?.remoteJid as string) && !content.delete?.fromMe) {
					additionalAttributes.edit = '8'
				} else {
					additionalAttributes.edit = '7'
				}
			} else if (isEditMsg) {
				additionalAttributes.edit = '1'
			} else if (isPinMsg) {
				additionalAttributes.edit = '2'
			} else if (isPollMessage) {
				additionalNodes.push({
					tag: 'meta',
					attrs: {
						polltype: 'creation'
					}
				})
			} else if (isEventMsg) {
				additionalNodes.push({
					tag: 'meta',
					attrs: {
						event_type: 'creation'
					}
				})
			}

			// Interactive messages in 1:1 chats also carry the `bot` node
			// (gifted-btns does the same for private chats).
			if (
				!isJidGroup(jid) &&
				('nativeFlow' in content || 'interactiveButtons' in content)
			) {
				additionalNodes.push({ tag: 'bot', attrs: { biz_bot: '1' } })
			}

			await relayMessage(jid, fullMsg.message!, {
				messageId: fullMsg.key.id!,
				useCachedGroupMetadata: options.useCachedGroupMetadata,
				additionalAttributes,
				statusJidList: options.statusJidList,
				additionalNodes
			})
			if (config.emitOwnEvents) {
				process.nextTick(async () => {
					await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'))
				})
			}

			return fullMsg
		}
	}

	/**
	 * Pin a message in a chat for everyone, for `duration` seconds.
	 * The server accepts 24 hours (86400), 7 days (604800) or
	 * 30 days (2592000); defaults to 24 hours.
	 *
	 * Safety: the message must exist in the chat first. Pinning a
	 * message that is not there gets the account flagged, so the pin
	 * is only sent after the message is found in the store. A missing
	 * message is refused here instead of sent.
	 */
	const pinMessage = async (
		jid: string,
		key: WAMessageKey,
		duration: 86400 | 604800 | 2592000 = 86400
	) => {
		if (key.remoteJid && key.remoteJid !== jid) {
			throw new Error(`refusing to pin message ${key.id}: it belongs to ${key.remoteJid}, not ${jid}`)
		}
		const found = typeof getMessage === 'function' ? await getMessage({ ...key, remoteJid: jid }) : undefined
		if (!found) {
			throw new Error(`refusing to pin message ${key.id} in ${jid}: message not found in this chat`)
		}
		return sendMessage(jid, { pin: key, type: proto.PinInChat.Type.PIN_FOR_ALL, time: duration })
	}

	/** Remove a pin from a message in a chat. */
	const unpinMessage = async (jid: string, key: WAMessageKey) => {
		return sendMessage(jid, { pin: key, type: proto.PinInChat.Type.UNPIN_FOR_ALL })
	}

	/**
	 * Post a personal status (story) visible to your contacts.
	 * Same content shapes as sendMessage: { text }, { image, caption },
	 * { video, caption }, { audio, ptt }, { sticker }, etc.
	 */
	const sendPersonalStatus = async (content: AnyMessageContent, options: MiscMessageGenerationOptions = {}) => {
		return sendMessage('status@broadcast', content, options)
	}


	/**
	 * Post a personal status visible only to the given close friends.
	 * The status carries the close-friends audience marker and is
	 * fanned out only to `closeFriendJids`.
	 */
	const sendCloseFriendsStatus = async (
		content: AnyMessageContent,
		closeFriendJids: string[],
		options: MiscMessageGenerationOptions = {}
	) => {
		return sendMessage('status@broadcast', closeFriendsStatusContent(content), {
			...options,
			statusJidList: closeFriendJids
		})
	}


	/**
	 * Mark a status as viewed. `key` is the status message key —
	 * group status keys carry the group JID, personal status keys
	 * carry 'status@broadcast'. `participant` is the status author
	 * and defaults to your own JID.
	 */
	const markStatusViewed = async (key: WAMessageKey, participant?: string) => {
		await readMessages([buildStatusViewKey(key, participant ?? authState.creds.me?.id)])
	}

	/**
	 * React to a status (group or personal). `jid` is the group JID
	 * for a group status, or 'status@broadcast' for a personal status
	 * (pass your own JID in `statusJidList` for personal statuses,
	 * as the reaction is fanned out to that list).
	 */
	const reactToStatus = async (
		jid: string,
		key: WAMessageKey,
		emoji: string,
		statusJidList?: string[]
	) => {
		return sendMessage(
			jid,
			{ react: { key, text: emoji } },
			statusJidList ? { statusJidList } : {}
		)
	}

	/**
	 * Report spam two ways: by target JID (`sock.reportSpam(jid, options?)`,
	 * one IQ, one summary) or by messages (`sock.reportSpam(messages,
	 * options?)`, one IQ per message, one result per message).
	 */
	const reportSpamSocket = ((targetOrMessages: string | WAMessage[], options: SpamReportOptions = {}) =>
		typeof targetOrMessages === 'string'
			? reportTarget(targetOrMessages, reportDeps, options)
			: reportSpam(targetOrMessages, reportDeps, options)) as {
		(messages: WAMessage[], options?: SpamReportOptions): Promise<SpamReportResult[]>
		(jid: string, options?: SpamReportOptions): Promise<SpamReportTargetResult>
	}

	/**
	 * Vote on a poll by option name. The vote is encrypted with the poll
	 * creation message's secret, so pass it in `pollInfo` — the fork does
	 * not look the creation message up in any store. `creatorJid` defaults
	 * to the author of `pollCreationMessageKey` (the same derivation the
	 * vote decryption uses). The voter JID is the bot's LID when the poll
	 * is LID-addressed, else its phone JID — receivers decrypt with the
	 * voter JID from the vote message's key, so the wrong form makes the
	 * vote undecryptable and it never counts. The vote is sent through the
	 * raw pollUpdateMessage passthrough, so no new send plumbing was needed.
	 */
	const sendPollVote = async (
		jid: string,
		pollCreationMessageKey: WAMessageKey,
		options: string | string[],
		pollInfo: { messageSecret: Uint8Array; creatorJid?: string }
	) => {
		const meIdNormalised = jidNormalizedUser(assertMeId(authState.creds))
		const meLidNormalised = authState.creds.me?.lid ? jidNormalizedUser(authState.creds.me.lid) : null
		const pollMsgId = pollCreationMessageKey.id
		if (!pollMsgId) {
			throw new Boom('pollCreationMessageKey needs an id', { statusCode: 400 })
		}

		const optionNames = Array.isArray(options) ? options : [options]
		if (!optionNames.length) {
			throw new Boom('sendPollVote needs at least one option', { statusCode: 400 })
		}

		// The vote is decrypted by other clients with the voter JID from the
		// vote message's key. In a LID-addressed group that is the voter's
		// LID, but meIdNormalised is the phone JID — encrypting with it makes
		// the vote fail AES-GCM auth on every client so it never counts, even
		// though the send succeeds (2026-11-21, "Alice" poll: vote reported
		// sent with an ID but the poll stayed 0/0). Use the LID when the poll
		// is LID-addressed.
		const creatorJid = pollInfo.creatorJid || getKeyAuthor(pollCreationMessageKey, meIdNormalised)
		const voterJid = (creatorJid.endsWith('@lid') || pollCreationMessageKey.participant?.endsWith('@lid') || pollCreationMessageKey.addressingMode === 'lid') && meLidNormalised
			? meLidNormalised
			: meIdNormalised

		const vote = encryptPollVote(
			{ selectedOptions: optionNames.map(name => sha256(Buffer.from(name))) },
			{
				pollCreatorJid: creatorJid,
				pollMsgId,
				pollEncKey: pollInfo.messageSecret,
				voterJid
			}
		)

		return sendMessage(jid, {
			pollUpdateMessage: {
				pollCreationMessageKey,
				vote,
				senderTimestampMs: Date.now()
			}
		})
	}

	return {
		...sock,
		userDevicesCache,
		devicesMutex,
		issuePrivacyTokens,
		assertSessions,
		relayMessage,
		sendGroupStatus: (jid: string, content: AnyMessageContent, options: GroupStatusOptions = {}) =>
			sendGroupStatus(
				jid,
				content,
				{
					relayMessage,
					waUploadToServer,
					userJid: authState.creds.me?.id,
					linkPreviewImageThumbnailWidth,
					generateHighQualityLinkPreview,
					httpRequestOptions,
					logger
				},
				options
			),
		sendChannelStatus: (jid: string, content: AnyMessageContent, options: ChannelStatusOptions = {}) =>
			sendChannelStatus(
				jid,
				content,
				{
					sendNode,
					waUploadToServer,
					userJid: authState.creds.me?.id
				},
				options
			),
		newsletterSendStatus: async (
			jid: string,
			content: ChannelStatusContent,
			options: ChannelStatusOptions = {}
		): Promise<NewsletterStatusSent> => {
			const sent = await sendChannelStatus(
				jid,
				content,
				{
					sendNode,
					waUploadToServer,
					userJid: authState.creds.me?.id
				},
				options
			)

			// The server-assigned id of a posted status only arrives in the
			// server echo of that status (an incoming <status> stanza,
			// surfaced as 'newsletter.status'). The echo is a network round
			// trip away, so attaching the listener right after the send
			// cannot miss it. It is matched by the stanza id from the send.
			// If the echo does not arrive in time (or the server rejected
			// the post), the server id stays undefined — the send itself
			// already went out.
			const newsletterStatusServerId = await new Promise<string | undefined>(resolve => {
				const onStatus = (status: ChannelStatus) => {
					if (status.channelJid === jid && status.id === sent.id) {
						clearTimeout(timer)
						ev.off('newsletter.status', onStatus)
						resolve(status.serverId)
					}
				}
				const timer = setTimeout(() => {
					ev.off('newsletter.status', onStatus)
					resolve(undefined)
				}, CHANNEL_STATUS_ECHO_TIMEOUT_MS)
				ev.on('newsletter.status', onStatus)
			})

			return { ...sent, newsletterStatusServerId }
		},
		newsletterReactStatus: (jid: string, serverId: string, reaction: string | null) =>
			reactChannelStatus(jid, serverId, reaction, { query, generateMessageTag }),
		newsletterRevokeStatus: (jid: string, statusId: string) =>
			revokeChannelStatus(jid, statusId, { query, generateMessageTag }),
		newsletterFetchStatus: (jid: string, options: ChannelStatusFetchOptions) =>
			fetchChannelStatuses(jid, options, { query, generateMessageTag }),
		newsletterFetchStatusResponses: (jid: string, serverId: string, options: ChannelStatusResponsesOptions) =>
			fetchChannelStatusResponses(jid, serverId, options, { query, generateMessageTag }),
		newsletterSendStatusViewReceipt: (jid: string, receiptStanzaId: string, sortId: number) =>
			sendChannelStatusViewReceipt(jid, receiptStanzaId, sortId, { sendNode }),
		newsletterScheduleChannelPost: (
			jid: string,
			content: AnyMessageContent,
			publishAtMs: number,
			options: ChannelScheduleOptions = {}
		) =>
			scheduleChannelPost(
				jid,
				content,
				publishAtMs,
				{
					sendNode,
					waUploadToServer,
					userJid: authState.creds.me?.id
				},
				options
			),
		newsletterRescheduleChannelPost: (
			jid: string,
			clientId: string,
			content: AnyMessageContent,
			publishAtMs: number,
			options: ChannelScheduleOptions = {}
		) =>
			rescheduleChannelPost(
				jid,
				clientId,
				content,
				publishAtMs,
				{
					sendNode,
					waUploadToServer,
					userJid: authState.creds.me?.id,
					query,
					generateMessageTag
				},
				options
			),
		newsletterSendChannelPostNow: (
			jid: string,
			clientId: string,
			content: AnyMessageContent,
			options: ChannelScheduleOptions = {}
		) =>
			sendChannelPostNow(
				jid,
				clientId,
				content,
				{
					sendNode,
					waUploadToServer,
					userJid: authState.creds.me?.id,
					query,
					generateMessageTag
				},
				options
			),
		newsletterCancelChannelPost: (jid: string, clientId: string) =>
			cancelChannelPost(jid, clientId, { query, generateMessageTag }),
		newsletterFetchChannelScheduledPosts: (jid: string, options: ChannelScheduleFetchOptions) =>
			fetchChannelScheduledPosts(jid, options, { query, generateMessageTag }),
		newsletterDirectorySearch: (searchText: string, options: NewsletterDirectorySearchOptions = {}) =>
			searchNewsletterDirectory(searchText, options, { query, generateMessageTag }),
		newsletterDirectoryList: (options: NewsletterDirectoryListOptions = {}) =>
			listNewsletterDirectory(options, { query, generateMessageTag }),
		pinMessage,
		unpinMessage,
		sendPersonalStatus,
		sendCloseFriendsStatus,
		markStatusViewed,
		reactToStatus,
		sendGroupHistory: (
			jid: string,
			receivers: string[],
			messages: proto.IWebMessageInfo[],
			options: SendGroupHistoryOptions = {}
		) =>
			sendGroupHistory(
				jid,
				receivers,
				messages,
				{
					relayMessage,
					waUploadToServer,
					userJid: authState.creds.me?.id,
					logger
				} satisfies GroupHistoryDeps,
				options
			),
		checkUsername: (username: string, includeSuggestions = true, sessionId?: string) =>
			checkUsername(username, usernameDeps, includeSuggestions, sessionId),
		checkUsernameMulti: (usernames: string[]) => checkUsernameMulti(usernames, usernameDeps),
		setUsername: (username: string, options: SetUsernameOptions = {}) => setUsername(username, usernameDeps, options),
		deleteUsername: () => deleteUsername(usernameDeps),
		getMyUsername: () => getMyUsername(usernameDeps),
		getUsernameRecommendations: (source: UsernameSource | null = null) =>
			getUsernameRecommendations(usernameDeps, source),
		setUsernamePin: (pin: string | null) => setUsernamePin(pin, usernameDeps),
		findUserByUsername: (username: string, pin?: string) => findUserByUsername(username, usernameDeps, pin),
		fetchContactUsernames: (...jids: string[]) => fetchContactUsernames(jids, usernameDeps),
		setUsernameQueryIds: (ids: Partial<UsernameQueryIds>) => setUsernameQueryIds(ids),
		USERNAME_QUERY_IDS,
		USERNAME_CHECK_RESULT,
		USERNAME_SOURCE,
		reportSpam: reportSpamSocket,
		reportContact: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportContact(jid, messages, reportDeps, options),
		reportGroup: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportGroup(jid, messages, reportDeps, options),
		reportStatus: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportStatus(jid, messages, reportDeps, options),
		reportNewsletter: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportNewsletter(jid, messages, reportDeps, options),
		reportChannelStatus: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportChannelStatus(jid, messages, reportDeps, options),
		reportEvent: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportEvent(jid, messages, reportDeps, options),
		reportAndBlock: (jid: string, messages: WAMessage[], options: SpamReportOptions = {}) =>
			reportAndBlock(jid, messages, reportDeps, options),
		SPAM_FLOWS,
		SPAM_REPORT_REASONS,
		getPNForLID: (lid: string) => signalRepository.lidMapping.getPNForLID(lid),
		getPNsForLIDs: (lids: string[]) => signalRepository.lidMapping.getPNsForLIDs(lids),
		getLIDForPN: (pn: string) => signalRepository.lidMapping.getLIDForPN(pn),
		getLIDsForPNs: (pns: string[]) => signalRepository.lidMapping.getLIDsForPNs(pns),
		sendStickerPack: (jid: string, pack: StickerPack) => sendStickerPack(jid, pack, stickerPackDeps),
		setGroupWallpaper: (jid: string, image: Buffer | { url: string } | string | null, options: ChatThemeOptions = {}) =>
			setGroupWallpaper(chatThemeDeps, jid, image, options),
		resetGroupWallpaper: (jid: string, options: ChatThemeOptions & { isDoodleEnabled?: boolean } = {}) =>
			resetGroupWallpaper(chatThemeDeps, jid, options),
		setGroupColorScheme: (
			jid: string,
			colorSchemeId: string,
			options: ChatThemeOptions & { allowUnverifiedPartialUpdate?: boolean } = {}
		) => setGroupColorScheme(chatThemeDeps, jid, colorSchemeId, options),
		setDirectChatWallpaper: (
			jid: string,
			image: Buffer | { url: string } | string | null,
			options: ChatThemeOptions = {}
		) => setDirectChatWallpaper(chatThemeDeps, jid, image, options),
		resetDirectChatWallpaper: (jid: string, options: ChatThemeOptions & { isDoodleEnabled?: boolean } = {}) =>
			resetDirectChatWallpaper(chatThemeDeps, jid, options),
		setDirectChatColorScheme: (
			jid: string,
			colorSchemeId: string,
			options: ChatThemeOptions & { allowUnverifiedPartialUpdate?: boolean } = {}
		) => setDirectChatColorScheme(chatThemeDeps, jid, colorSchemeId, options),
		clearChatTheme: (jid: string, options: ChatThemeOptions = {}) => clearChatTheme(chatThemeDeps, jid, options),
		requestPayment: (jid: string, options: RequestPaymentOptions) => requestPayment(jid, options, paymentDeps),
		sendPayment: (jid: string, options: SendPaymentOptions) => sendPayment(jid, options, paymentDeps),
		declinePaymentRequest: (jid: string, key: WAMessageKey) => declinePaymentRequest(jid, key, paymentDeps),
		cancelPaymentRequest: (jid: string, key: WAMessageKey) => cancelPaymentRequest(jid, key, paymentDeps),
		sendPaymentInvite: (jid: string, options: PaymentInviteOptions = {}) =>
			sendPaymentInvite(jid, options, paymentDeps),
		deleteMessage,
		sendReceipt,
		sendReceipts,
		readMessages,
		refreshMediaConn,
		// Function (not getter) so the spread in chats.ts preserves the live closure binding.
		getMediaHost: () => mediaHost,
		waUploadToServer,
		fetchPrivacySettings,
		sendPeerDataOperationMessage,
		sendPeerMessage,
		requestAppStateSyncKey,
		createParticipantNodes,
		getUSyncDevices,
		messageRetryManager,
		updateMemberLabel,
		updateMediaMessage: async (message: WAMessage) => {
			const content = assertMediaContent(message.message)
			const mediaKey = content.mediaKey!
			const meId = authState.creds.me!.id
			const node = encryptMediaRetryRequest(message.key, mediaKey, meId)

			let error: Error | undefined = undefined
			await Promise.all([
				sendNode(node),
				waitForMsgMediaUpdate(async update => {
					const result = update.find(c => c.key.id === message.key.id)
					if (result) {
						if (result.error) {
							error = result.error
						} else {
							try {
								const media = decryptMediaRetryData(result.media!, mediaKey, result.key.id!)
								if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
									const resultStr = proto.MediaRetryNotification.ResultType[media.result!]
									throw new Boom(`Media re-upload failed by device (${resultStr})`, {
										data: media,
										statusCode: getStatusCodeForMediaRetry(media.result!) || 404
									})
								}

								content.directPath = media.directPath
								content.url = getUrlFromDirectPath(content.directPath!, mediaHost)

								logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful')
							} catch (err: any) {
								error = err
							}
						}

						return true
					}
				})
			])

			if (error) {
				throw error
			}

			ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }])

			return message
		},
		sendMessage,
		sendPollVote,
		newsletterSendPollVote: (jid: string, parentServerId: string | number, options: string | string[]) =>
			sendNewsletterPollVote(jid, parentServerId, options, { query, generateMessageTag }),
	}
}
