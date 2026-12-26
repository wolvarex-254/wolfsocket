import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { proto } from 'protococktail'
import { type Transform } from 'stream'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	DownloadableMessage,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import { sha256 } from './crypto'
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics'
import { hasGroupStatusWrapper, isGroupStatusAddon, wrapGroupStatusMessage } from './group-status'
import { httpFetch } from './http-request'
import {
	buildInteractiveContent,
	buildListMessage,
	buildNativeFlowResponse,
	buildTemplateMessage,
	type InteractiveMediaPreparer,
	replyButtonsToInteractive
} from './interactive-messages'
import type { ILogger } from './logger'
import {
	downloadContentFromMessage,
	encryptedStream,
	generateThumbnail,
	getAudioDuration,
	getAudioMimetype,
	getAudioWaveform,
	getRawMediaUploadData,
	getVideoMetadata,
	isAnimatedWebp,
	isAnimatedWebpFile,
	type MediaDownloadOptions
} from './messages-media'
import { registerNewsletterMediaHandle } from './newsletter-media'
import { shouldIncludeReportingToken } from './reporting-utils'
import { linkedTextToAIRichResponse, markdownToAIRichResponse } from './rich-response'
import { prepareStickerPackMessage } from './sticker-pack'
import { canCarryStickerSound, readSoundSticker, readStickerSound, wrapSoundSticker } from './sticker-sound'

import type { WolfNativeFlowButton, WolfWolfNativeFlowButtonShorthand } from '../Types/Message'

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, any> ? T : never
type RequireKey<T, K extends keyof T> = T & {
	[P in K]-?: Exclude<T[P], null | undefined>
}

type WithKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? RequireKey<T, K> : never) : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	jpegThumbnail?: string
	mimetype?: string
	isAiSticker?: boolean
	isAvatar?: boolean
	isLottie?: boolean
	accessibilityLabel?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
	isAnimated?: boolean
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	const url = extractUrlFromText(text)
	if (!!getUrlInfo && url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error: any) {
			// ignore if fails
			logger?.warn({ trace: error.stack }, 'url generation failed')
		}
	}
}

/** ARGB value of a hex string (`#RRGGBB` or `#AARRGGBB`) or a number, as an unsigned 32 bit integer */
const assertColor = (color: string | number) => {
	if (typeof color === 'number') {
		return color >>> 0
	}

	let hex = color.trim().replace('#', '')
	if (hex.length <= 6) {
		hex = 'FF' + hex.padStart(6, '0')
	}

	return parseInt(hex, 16)
}

const hasBackgroundColor = ({ backgroundColor }: { backgroundColor?: string | number }) =>
	typeof backgroundColor === 'number' || !!backgroundColor

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
) => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		if (key in message) {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const uploadData: MediaUploadData = {
		...message,
		media: (message as any)[mediaType]
	}
	delete (uploadData as any)[mediaType]
	// a sidecar only matches the encryption it was computed from; a caller-supplied
	// one (e.g. copied off a received message) would break partial playback
	delete (uploadData as any).streamingSidecar
	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)
	// a voice note always goes out as Ogg Opus; other audio gets the type of the file
	const requiresAudioMimetype = mediaType === 'audio' && !uploadData.mimetype && !uploadData.ptt
	// The protobuf cache holds encrypted chat media and cannot carry a newsletter upload handle.
	const cacheableKey =
		!isNewsletter &&
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		// kept apart, as an entry of the other kind can hold a mimetype set by the caller
		(requiresAudioMimetype ? 'audio-detected' : mediaType) + ':' + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	// set before the cache is read: the color belongs to this message, not to the uploaded file
	if (mediaType === 'audio' && uploadData.ptt === true && hasBackgroundColor(options)) {
		uploadData.backgroundArgb = assertColor(options.backgroundColor!)
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`
			if (requiresAudioMimetype) {
				// the cached message has the type read from the file
				delete uploadData.mimetype
			}

			// the cached copy may carry the color of the message that uploaded it
			delete obj.audioMessage?.backgroundArgb
			Object.assign(obj[key as keyof proto.Message]!, { ...uploadData, media: undefined })

			return obj
		}
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	const requiresWaveformProcessing =
		mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined'
	// without these the recipient sees no duration & a guessed bubble shape until the video downloads
	const requiresVideoMetadata =
		mediaType === 'video' &&
		(typeof uploadData.seconds === 'undefined' ||
			typeof uploadData.width === 'undefined' ||
			typeof uploadData.height === 'undefined')
	// WA Web sets isAnimated from the file (WAWebStickerUtils); callers rarely know to pass it
	let requiresAnimationDetection = mediaType === 'sticker' && typeof uploadData.isAnimated === 'undefined'
	if (requiresAnimationDetection && Buffer.isBuffer(uploadData.media)) {
		uploadData.isAnimated = isAnimatedWebp(uploadData.media)
		requiresAnimationDetection = false
	}

	/** Fills in what the receiving client needs to render the media and the caller left out */
	const addMediaMetadata = async (filePath: string) => {
		try {
			if (requiresAudioMimetype) {
				// on its own, so a failure doesn't cost the duration as well
				const detected = await getAudioMimetype(filePath).catch(err => {
					logger?.warn({ err }, 'failed to read audio mimetype')
					return undefined
				})
				uploadData.mimetype = detected ?? uploadData.mimetype
				logger?.debug({ mimetype: uploadData.mimetype }, 'read audio mimetype')
			}

			if (requiresThumbnailComputation) {
				const { thumbnail, originalImageDimensions } = await generateThumbnail(
					filePath,
					mediaType as 'image' | 'video',
					options
				)
				uploadData.jpegThumbnail = thumbnail
				if (originalImageDimensions) {
					uploadData.width ??= originalImageDimensions.width
					uploadData.height ??= originalImageDimensions.height
					logger?.debug('set dimensions')
				}

				logger?.debug('generated thumbnail')
			}

			if (requiresDurationComputation) {
				uploadData.seconds = await getAudioDuration(filePath)
				logger?.debug('computed audio duration')
			}

			if (requiresVideoMetadata) {
				const metadata = await getVideoMetadata(filePath)
				if (metadata) {
					uploadData.seconds ??= metadata.seconds
					// keep caller-provided dimensions together rather than mixing them with the file's
					if (typeof uploadData.width === 'undefined' && typeof uploadData.height === 'undefined') {
						uploadData.width = metadata.width
						uploadData.height = metadata.height
					}

					logger?.debug({ metadata }, 'read video metadata')
				}
			}

			if (requiresWaveformProcessing) {
				uploadData.waveform = await getAudioWaveform(filePath, logger)
				logger?.debug('processed waveform')
			}

			if (requiresAnimationDetection) {
				uploadData.isAnimated = await isAnimatedWebpFile(filePath)
				logger?.debug({ isAnimated: uploadData.isAnimated }, 'detected sticker animation')
			}
		} catch (error) {
			logger?.warn({ trace: (error as any).stack }, 'failed to obtain extra info')
		}
	}

	if (isNewsletter) {
		logger?.info('Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			options.mediaTypeOverride || mediaType,
			logger
		)

		let uploadType = mediaType
		if (mediaType === 'video') {
			uploadType = uploadData.ptv ? 'ptv' : uploadData.gifPlayback ? 'gif' : 'video'
		} else if (mediaType === 'audio' && uploadData.ptt) {
			uploadType = 'ptt'
		}

		// channel media is sent unencrypted, so the uploaded file is the original
		const metadata = addMediaMetadata(filePath)
		let upload: Awaited<ReturnType<WAMediaUploadFunction>>
		try {
			upload = await options.upload(filePath, {
				fileEncSha256B64: fileSha256.toString('base64'),
				mediaType: uploadType,
				timeoutMs: options.mediaUploadTimeoutMs,
				newsletter: true
			})
		} finally {
			// addMediaMetadata never rejects; let it finish reading the file before it is removed
			await metadata
			await fs.unlink(filePath).catch(err => logger?.warn({ err }, 'failed to remove temporary newsletter media'))
		}

		const { mediaUrl, directPath, handle, thumbnailDirectPath, thumbnailSha256 } = upload
		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				// channel previews load this server-generated thumbnail (WAWebGenerateImageMessageProto)
				...(thumbnailDirectPath && thumbnailSha256
					? { thumbnailDirectPath, thumbnailSha256: Buffer.from(thumbnailSha256, 'base64') }
					: {}),
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
		}

		if (obj.stickerMessage) {
			obj.stickerMessage.stickerSentTs = Date.now()
		}

		if (handle) {
			const key = getContentType(obj)
			const payload = key && obj[key]
			if (payload && typeof payload === 'object') {
				registerNewsletterMediaHandle(payload, handle)
			}
		}

		return obj
	}

	const requiresOriginalForSomeProcessing =
		requiresAudioMimetype ||
		requiresDurationComputation ||
		requiresThumbnailComputation ||
		requiresWaveformProcessing ||
		requiresVideoMetadata ||
		requiresAnimationDetection
	const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength, streamingSidecar } =
		await encryptedStream(uploadData.media, options.mediaTypeOverride || mediaType, {
			logger,
			saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
			opts: options.options
		})

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const metadata = addMediaMetadata(originalFilePath!)
	const { mediaUrl, directPath } = await (async () => {
		const result = await options.upload(encFilePath, {
			fileEncSha256B64,
			mediaType,
			timeoutMs: options.mediaUploadTimeoutMs
		})
		logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
		return result
	})().finally(async () => {
		// addMediaMetadata never rejects; let it finish reading the original before it is removed
		await metadata
		// each on its own, so a failure doesn't leave the other file behind
		await Promise.all(
			[encFilePath, originalFilePath].map(
				path => path && fs.unlink(path).catch(err => logger?.warn({ err }, 'failed to remove tmp file'))
			)
		)
		logger?.debug('removed tmp files')
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			...(streamingSidecar ? { streamingSidecar } : {}),
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		})
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (obj.stickerMessage) {
		// wolfsocket enhanced sticker fields
		if (typeof uploadData.isAiSticker === 'boolean') obj.stickerMessage.isAiSticker = uploadData.isAiSticker
		if (typeof uploadData.isAvatar === 'boolean') obj.stickerMessage.isAvatar = uploadData.isAvatar
		if (typeof uploadData.isLottie === 'boolean') obj.stickerMessage.isLottie = uploadData.isLottie
		if (typeof uploadData.accessibilityLabel === 'string') obj.stickerMessage.accessibilityLabel = uploadData.accessibilityLabel
		obj.stickerMessage.stickerSentTs ||= Date.now()
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	// hacky copy
	content = normalizeMessageContent(content)
	content = proto.Message.decode(proto.Message.encode(content!).finish())

	let key = Object.keys(content)[0] as keyof proto.IMessage

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	if (key === 'conversation') {
		content.extendedTextMessage = { text: content[key] }
		delete content.conversation

		key = 'extendedTextMessage'
	}

	const key_ = content?.[key] as { contextInfo: proto.IContextInfo }
	if (score > 0) {
		key_.contextInfo = { forwardingScore: score, isForwarded: true }
	} else {
		key_.contextInfo = {}
	}

	return content
}

export const hasNonNullishProperty = <K extends PropertyKey>(
	message: AnyMessageContent,
	key: K
): message is ExtractByKey<AnyMessageContent, K> => {
	return (
		typeof message === 'object' &&
		message !== null &&
		key in message &&
		(message as any)[key] !== null &&
		(message as any)[key] !== undefined
	)
}

function hasOptionalProperty<T, K extends PropertyKey>(obj: T, key: K): obj is WithKey<T, K> {
	return typeof obj === 'object' && obj !== null && key in obj && (obj as any)[key] !== null
}

/**
 * Build the native-flow button array for an interactiveMessage.
 *
 * Each entry of `nativeFlow` is either a shorthand button ({ id }, { copy },
 * { url }, { call }, { sections }) or an already-shaped native-flow row
 * which is passed through untouched.
 *
 * Optional top-level extras:
 * - offerText (+ offerUrl, offerCode, offerExpiration) -> limited_time_offer
 * - optionText (+ optionTitle) -> bottom_sheet
 */
export const prepareNativeFlowButtons = (
	message: {
		nativeFlow: WolfNativeFlowButton[] | { buttons: WolfNativeFlowButton[] }
		offerText?: string
		offerUrl?: string
		offerCode?: string
		offerExpiration?: number
		optionText?: string
		optionTitle?: string
	}
): proto.Message.InteractiveMessage.INativeFlowMessage => {
	const buttons = message.nativeFlow
	const isButtonsFieldArray = Array.isArray(buttons)
	const correctedField = isButtonsFieldArray ? buttons : buttons.buttons
	const messageParamsJson: { limited_time_offer?: unknown; bottom_sheet?: unknown } = {}
	if (hasOptionalProperty(message, 'offerText') && !!message.offerText) {
		Object.assign(messageParamsJson, {
			limited_time_offer: {
				text: message.offerText,
				url: message.offerUrl,
				copy_code: message.offerCode,
				expiration_time: message.offerExpiration
			}
		})
	}
	if (hasOptionalProperty(message, 'optionText') && !!message.optionText) {
		Object.assign(messageParamsJson, {
			bottom_sheet: {
				in_thread_buttons_limit: 1,
				divider_indices: Array.from({ length: correctedField.length }, (_, index) => index),
				list_title: message.optionTitle || '📄 Select Options',
				button_title: message.optionText
			}
		})
	}
	return {
		buttons: correctedField.map(button => {
			const shorthand = button as WolfWolfNativeFlowButtonShorthand
			const buttonText = shorthand.text || shorthand.buttonText
			const buttonIcon = shorthand.icon?.toUpperCase()
			if (hasOptionalProperty(button, 'id') && !!button.id) {
				return {
					name: 'quick_reply',
					buttonParamsJson: JSON.stringify({
						display_text: buttonText || '👉🏻 Click',
						id: button.id,
						icon: buttonIcon
					})
				}
			} else if (hasOptionalProperty(button, 'copy') && !!button.copy) {
				return {
					name: 'cta_copy',
					buttonParamsJson: JSON.stringify({
						display_text: buttonText || '📋 Copy',
						copy_code: button.copy,
						icon: buttonIcon
					})
				}
			} else if (hasOptionalProperty(button, 'url') && !!button.url) {
				return {
					name: 'cta_url',
					buttonParamsJson: JSON.stringify({
						display_text: buttonText || '🌐 Visit',
						url: button.url,
						merchant_url: button.url,
						webview_interaction: button.useWebview,
						icon: buttonIcon
					})
				}
			} else if (hasOptionalProperty(button, 'call') && !!button.call) {
				return {
					name: 'cta_call',
					buttonParamsJson: JSON.stringify({
						display_text: buttonText || '📞 Call',
						phone_number: button.call,
						icon: buttonIcon
					})
				}
			} else if (hasOptionalProperty(button, 'sections') && !!button.sections) {
				return {
					name: 'single_select',
					buttonParamsJson: JSON.stringify({
						title: buttonText || '📋 Select',
						sections: button.sections,
						icon: buttonIcon
					})
				}
			}
			return button as proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton
		}),
		// an empty '{}' reads as custom params downstream and blocks the
		// cta_copy -> limited_time_offer adaptation, so omit it entirely
		...(Object.keys(messageParamsJson).length
			? { messageParamsJson: JSON.stringify(messageParamsJson) }
			: {})
	}
}

/** Media types that are valid at the top of an interactiveMessage header. */
export const hasValidInteractiveHeader = (message: WAMessageContent): boolean => {
	return !!(
		message.imageMessage ||
		message.videoMessage ||
		message.documentMessage ||
		message.productMessage ||
		message.locationMessage
	)
}

/**
 * Determines whether a message needs a biz binary node on the outgoing stanza.
 * Interactive shapes (buttons/list/template/native-flow) are rejected or
 * rendered stripped without it.
 */
export const shouldIncludeBizBinaryNode = (message: WAMessageContent): boolean => {
	return !!(
		message.buttonsMessage ||
		message.listMessage ||
		message.templateMessage ||
		(message.interactiveMessage && message.interactiveMessage.nativeFlowMessage)
	)
}

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	let m: WAMessageContent = {}
	const prepareInteractiveMedia: InteractiveMediaPreparer = media => prepareWAMessageMedia(media, options)
	// a raw buttonsMessage is dropped by WA Web and not rendered by the phone apps, only its copy button form is
	if ((message as { buttonsMessage?: unknown }).buttonsMessage) {
		throw new Boom('buttonsMessage is no longer sent; use replyButtons or interactive (native flow) instead', {
			statusCode: 400
		})
	} else if (hasNonNullishProperty(message, 'interactive')) {
		m = await buildInteractiveContent(message.interactive, prepareInteractiveMedia, options.logger)
	} else if (hasNonNullishProperty(message, 'replyButtons')) {
		m = await buildInteractiveContent(
			replyButtonsToInteractive(message.replyButtons),
			prepareInteractiveMedia,
			options.logger
		)
	} else if (hasNonNullishProperty(message, 'template')) {
		m.templateMessage = await buildTemplateMessage(message.template, prepareInteractiveMedia)
	} else if (hasNonNullishProperty(message, 'list')) {
		m.listMessage = buildListMessage(message.list)
	} else if (hasNonNullishProperty(message, 'nativeFlowResponse')) {
		m.interactiveResponseMessage = buildNativeFlowResponse(message.nativeFlowResponse)
	} else if (hasNonNullishProperty(message, 'text')) {
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		if (typeof urlInfo === 'undefined') {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (hasBackgroundColor(options)) {
			extContent.backgroundArgb = assertColor(options.backgroundColor!)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasNonNullishProperty(message, 'markdownTable')) {
		const richResponse = markdownToAIRichResponse(message.markdownTable, { title: message.tableTitle })
		richResponse.contextInfo = { ...richResponse.contextInfo, ...message.contextInfo }
		m.botForwardedMessage = { message: { richResponseMessage: richResponse } }
	} else if (hasNonNullishProperty(message, 'linkedText')) {
		const richResponse = linkedTextToAIRichResponse(message.linkedText)
		richResponse.contextInfo = { ...richResponse.contextInfo, ...message.contextInfo }
		m.botForwardedMessage = { message: { richResponseMessage: richResponse } }
	} else if (hasNonNullishProperty(message, 'contacts')) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if (hasNonNullishProperty(message, 'location')) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if (hasNonNullishProperty(message, 'react')) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		const react =
			options.jid && isJidStatusBroadcast(options.jid) && message.react.key
				? {
						...message.react,
						key: {
							...message.react.key,
							remoteJid: message.react.key.remoteJid || options.jid,
							...(message.react.key.participant
								? { participant: jidNormalizedUser(message.react.key.participant) }
								: {})
						}
					}
				: message.react

		m.reactionMessage = WAProto.Message.ReactionMessage.create(react)
	} else if (hasNonNullishProperty(message, 'delete')) {
		m.protocolMessage = {
			key: message.delete,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasNonNullishProperty(message, 'chatTheme')) {
		// Chat theme (colour scheme and/or wallpaper), sent as a
		// CHAT_THEME_SETTING protocol message. `chatThemeId` is a
		// WhatsApp theme name ('Royal-Blue'); it is normalised to the
		// colour-scheme form by adding '@Tonal' when it has no '@'.
		const theme = message.chatTheme || {}
		const themeSetting: proto.Message.IChatThemeSetting = {
			settingTimestampMs: theme.settingTimestampMs ?? Date.now()
		}

		if (theme.clearTheme === true) {
			themeSetting.clearTheme = true
		}

		if (theme.colorSchemeId || theme.chatThemeId) {
			const colorSchemeId =
				theme.colorSchemeId ||
				(String(theme.chatThemeId).includes('@') ? theme.chatThemeId : `${theme.chatThemeId}@Tonal`)

			themeSetting.colorSchemeId = String(colorSchemeId)
		}

		if (theme.defaultWallpaper !== undefined) {
			const defaultWallpaper =
				typeof theme.defaultWallpaper === 'boolean'
					? { isDoodleEnabled: theme.defaultWallpaper }
					: theme.defaultWallpaper

			themeSetting.defaultWallpaper = proto.Message.ChatDefaultWallpaper.fromObject(defaultWallpaper)
		}

		if (theme.solidColor !== undefined) {
			const solidColor = theme.solidColor
			const hexToArgb = (value: string | number | undefined, fallback: number) => {
				if (typeof value === 'number') {
					return value >= 0 && value <= 0xffffff ? (0xff000000 | value) >>> 0 : value >>> 0
				}

				if (typeof value !== 'string') {
					return fallback
				}

				const hex = value.trim().replace(/^#/, '').replace(/^0x/i, '')
				if (/^[0-9a-f]{6}$/i.test(hex)) {
					return (0xff000000 | parseInt(hex, 16)) >>> 0
				}

				if (/^[0-9a-f]{8}$/i.test(hex)) {
					return parseInt(hex, 16) >>> 0
				}

				return fallback
			}

			const solid: proto.Message.IChatSolidColorWallpaper = {
				backgroundLightArgb: hexToArgb(solidColor.colorLight ?? solidColor.color, 0xffffffff),
				backgroundDarkArgb: hexToArgb(solidColor.colorDark ?? solidColor.color, 0xff000000),
				isDoodleEnabled: solidColor.isDoodleEnabled ?? false
			}

			if (solidColor.doodleColorLight !== undefined) {
				solid.doodleLightArgb = hexToArgb(solidColor.doodleColorLight, 0)
			}

			if (solidColor.doodleColorDark !== undefined) {
				solid.doodleDarkArgb = hexToArgb(solidColor.doodleColorDark, 0)
			}

			themeSetting.solidColor = proto.Message.ChatSolidColorWallpaper.fromObject(solid)
		}

		if (theme.stockImage) {
			const wallpaper = theme.stockImage

			themeSetting.stockImage = proto.Message.ChatStockImageWallpaper.fromObject({
				stockImageId: wallpaper.stockImageId || wallpaper.id,
				dimLevel:
					wallpaper.dimLevel ?? (wallpaper.opacity !== undefined ? wallpaper.opacity / 100 : (theme.dimLevel ?? 0))
			})
		}

		if (theme.animatedWallpaper) {
			const wallpaper = theme.animatedWallpaper

			themeSetting.animatedWallpaper = proto.Message.ChatAnimatedWallpaper.fromObject({
				animatedWallpaperId: wallpaper.animatedWallpaperId || wallpaper.id,
				dimLevel:
					wallpaper.dimLevel ?? (wallpaper.opacity !== undefined ? wallpaper.opacity / 100 : (theme.dimLevel ?? 0))
			})
		}

		if (Object.keys(themeSetting).length > 1) {
			m.protocolMessage = {
				type: proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
				chatThemeSetting: proto.Message.ChatThemeSetting.fromObject(themeSetting)
			}
		} else {
			throw new Boom('chatTheme requires a color scheme, wallpaper, or clearTheme setting', { statusCode: 400 })
		}
	} else if (hasNonNullishProperty(message, 'forward')) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		m = prepareDisappearingMessageSettingContent(exp)
	} else if (hasNonNullishProperty(message, 'groupInvite')) {
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		//TODO: use built-in interface and get disappearing mode info etc.
		//TODO: cache / use store!?
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				const resp = await httpFetch(pfpUrl, {
					method: 'GET',
					dispatcher: options.options?.dispatcher,
					agent: options.options?.agent
				})
				if (resp.ok) {
					const buf = Buffer.from(await resp.arrayBuffer())
					m.groupInviteMessage.jpegThumbnail = buf
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0
	} else if (hasNonNullishProperty(message, 'keep') || hasNonNullishProperty(message, 'unkeep')) {
		const undo = !hasNonNullishProperty(message, 'keep')
		const key = undo ? (message as { unkeep: WAMessageKey }).unkeep : (message as { keep: WAMessageKey }).keep
		if (!key.id || !key.remoteJid) {
			throw new Boom('keep and unkeep require the key of the message', { statusCode: 400 })
		}

		const { remoteJid, fromMe, id, participant } = key
		m.keepInChatMessage = {
			key: { remoteJid, fromMe: !!fromMe, id, ...(participant ? { participant } : {}) },
			keepType: undo ? proto.KeepType.UNDO_KEEP_FOR_ALL : proto.KeepType.KEEP_FOR_ALL,
			timestampMs: Date.now()
		}
	} else if (hasNonNullishProperty(message, 'buttonReply')) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index,
					selectedCarouselCardIndex: message.buttonReply.carouselCardIndex
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if (hasOptionalProperty(message, 'ptv') && message.ptv && !(options.jid && isJidNewsletter(options.jid))) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video! }, options)
		m.ptvMessage = videoMessage
	} else if (hasNonNullishProperty(message, 'product')) {
		const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage }, options)
		m.productMessage = WAProto.Message.ProductMessage.create({
			...message,
			product: {
				...message.product,
				productImage: imageMessage
			}
		})
	} else if (hasNonNullishProperty(message, 'listReply')) {
		m.listResponseMessage = { ...message.listReply }
	} else if (hasNonNullishProperty(message, 'event')) {
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
		if (message.event.reminderOffsetSec !== undefined) {
			if (!Number.isInteger(message.event.reminderOffsetSec) || message.event.reminderOffsetSec < 0) {
				throw new Boom('event.reminderOffsetSec must be a whole number of seconds, 0 or more', { statusCode: 400 })
			}

			m.eventMessage.hasReminder = true
			m.eventMessage.reminderOffsetSec = message.event.reminderOffsetSec
		}
	} else if (hasNonNullishProperty(message, 'poll')) {
		message.poll.selectableCount = message.poll.selectableOptionsCount ?? message.poll.selectableCount ?? 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

		// wolfsocket quiz/timed poll extras
		const pollType = message.poll.pollType ?? proto.Message.PollType.POLL
		if (pollType === proto.Message.PollType.QUIZ) {
			if (message.poll.selectableCount !== 1) {
				throw new Boom('quiz polls must allow exactly one selection', { statusCode: 400 })
			}
			if (!message.poll.correctAnswer) {
				throw new Boom('quiz polls need a correctAnswer', { statusCode: 400 })
			}
			if (!message.poll.values.includes(message.poll.correctAnswer)) {
				throw new Boom('quiz correctAnswer must be one of the poll values', { statusCode: 400 })
			}
		}
		if (message.poll.endTime !== undefined) {
			// API takes unix seconds; the proto field is milliseconds. A value
			// this large is a millisecond timestamp passed by mistake — sending
			// it raw (or multiplying it) lands the close date absurdly far out,
			// and seconds sent raw render as already ended (Jan 1970 + ~20 days).
			if (message.poll.endTime > 4_100_000_000) {
				throw new Boom('poll endTime must be unix seconds, not milliseconds', { statusCode: 400 })
			}
			if (message.poll.endTime <= Date.now() / 1000) {
				throw new Boom('poll endTime must be in the future', { statusCode: 400 })
			}
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.poll.messageSecret || randomBytes(32)
		}

		const { contentType, optionImageHashes } = message.poll
		if (
			(contentType === 'IMAGE' || optionImageHashes) &&
			(contentType !== 'IMAGE' ||
				optionImageHashes?.length !== message.poll.values.length ||
				message.poll.values.some((_, index) => optionImageHashes[index]?.length !== 32))
		) {
			throw new Boom('Provide one SHA-256 image digest per image poll option', { statusCode: 400 })
		}

		const pollCreationMessage: proto.Message.IPollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.selectableCount,
			pollContentType: contentType && proto.Message.PollContentType[contentType],
			pollType,
			correctAnswer: message.poll.correctAnswer ? { optionName: message.poll.correctAnswer } : undefined,
			// proto endTime is unix milliseconds; the API takes seconds
			endTime: message.poll.endTime !== undefined ? message.poll.endTime * 1000 : undefined,
			hideParticipantName: message.poll.hideParticipantName,
			allowAddOption: message.poll.allowAddOption,
			options: message.poll.values.map((optionName, index) => {
				const imageHash = optionImageHashes?.[index]
				if (!imageHash) return { optionName }

				// WhatsApp matches the option against the child's fileSha256 using this hash.
				const nameHash = sha256(Buffer.from(optionName)).toString('hex')
				const optionHash = sha256(Buffer.from(nameHash + Buffer.from(imageHash).toString('base64'))).toString('hex')
				return { optionName, optionHash }
			})
		}

		if (message.poll.toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else if (
			pollType !== proto.Message.PollType.QUIZ &&
			(message.poll.endTime !== undefined || message.poll.hideParticipantName || message.poll.allowAddOption)
		) {
			// WhatsApp sends timed / hidden-voter / add-option polls as v6;
			// older slots render the endTime as already ended
			m.pollCreationMessageV6 = pollCreationMessage
		} else {
			if (message.poll.selectableCount === 1 || contentType === 'IMAGE') {
				// WA Web uses v3 for single-select and image polls.
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasNonNullishProperty(message, 'pollAddOption')) {
		// wolfsocket: add one option to an existing poll; hash matches vote aggregation
		if (!message.pollAddOption.option) {
			throw new Boom('pollAddOption needs an option', { statusCode: 400 })
		}
		m.pollAddOptionMessage = {
			pollCreationMessageKey: message.pollAddOption.pollCreationMessageKey,
			addOption: {
				optionName: message.pollAddOption.option,
				optionHash: sha256(Buffer.from(message.pollAddOption.option)).toString()
			}
		}
	} else if (hasNonNullishProperty(message, 'pollUpdateMessage')) {
		// wolfsocket: raw poll vote passthrough for callers that encrypted the vote themselves
		m.pollUpdateMessage = message.pollUpdateMessage
	} else if (hasNonNullishProperty(message, 'pollAddOptionMessage')) {
		m.pollAddOptionMessage = message.pollAddOptionMessage
	} else if (hasNonNullishProperty(message, 'album')) {
		m.albumMessage = {
			expectedImageCount: message.album.expectedImageCount,
			expectedVideoCount: message.album.expectedVideoCount
		}
	} else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasNonNullishProperty(message, 'requestLocation')) {
		m.requestLocationMessage = {}
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else if (hasNonNullishProperty(message, 'stickerReact')) {
		// wolfsocket: a sticker reaction is a plain stickerMessage whose
		// messageContextInfo carries a STICKER_ANNOTATION (11) association
		// pointing at the reacted-to message; there is no dedicated proto slot
		const { key, ...sticker } = message.stickerReact
		if (!key?.id) {
			throw new Boom('stickerReact needs the key of the message being reacted to', { statusCode: 400 })
		}

		m = await prepareWAMessageMedia(sticker, options)
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.STICKER_ANNOTATION,
				parentMessageKey: key
			}
		}
	} else if (hasNonNullishProperty(message, 'stickerPack')) {
		m.stickerPackMessage = await prepareStickerPackMessage(message.stickerPack, options)
	} else if (hasNonNullishProperty(message, 'sticker') && message.sound) {
		const { sound, ...sticker } = message
		if (!canCarryStickerSound(options.jid)) {
			throw new Boom('Stickers with sound cannot be sent to channels, statuses or bots', { statusCode: 400 })
		}

		// validate both halves before either uploads: a non-WebP sticker or an
		// over-limit sound must fail without leaving an orphan upload behind
		const [{ sticker: stickerBuffer, width, height }, { audio, ...soundInfo }] = await Promise.all([
			readSoundSticker(sticker.sticker, options.options),
			readStickerSound(sound, options.options, options.logger)
		])
		const [prepared, { audioMessage }] = await Promise.all([
			prepareWAMessageMedia(
				{ ...sticker, sticker: stickerBuffer, width: sticker.width ?? width, height: sticker.height ?? height },
				options
			),
			prepareWAMessageMedia({ audio, ...soundInfo }, options)
		])
		prepared.stickerMessage!.audioMessage = audioMessage
		m = prepared
	} else if (hasNonNullishProperty(message, 'addPollOption')) {
		// needs the poll secret and sender JIDs, which only the socket resolves
		throw new Boom('addPollOption can only be sent through sendMessage', { statusCode: 400 })
	} else if (hasNonNullishProperty(message, 'pollVote') || hasNonNullishProperty(message, 'eventResponse')) {
		throw new Boom('pollVote and eventResponse can only be sent through sendMessage', { statusCode: 400 })
	} else {
		m = await prepareWAMessageMedia(message as any, options)
	}

	// Interactive messages: native-flow buttons wrap the content built above
	// (a text body, or a prepared media header). `interactiveButtons` is the
	// gifted-btns-style alias for `nativeFlow`. This is a second stage, not
	// another branch of the chain above: `{ text, nativeFlow }` must reach
	// here, and the text branch above would swallow it first.
	if ('nativeFlow' in message || 'interactiveButtons' in message) {
		const flowButtons = message.nativeFlow ?? message.interactiveButtons
		if (!flowButtons) {
			throw new Boom('nativeFlow buttons are required', { statusCode: 400 })
		}
		const flowMessage = { ...message, nativeFlow: flowButtons }
		const interactiveMessage: proto.Message.IInteractiveMessage = {
			nativeFlowMessage: prepareNativeFlowButtons(flowMessage)
		}
		if (hasOptionalProperty(message, 'bizJid')) {
			interactiveMessage.collectionMessage = {
				bizJid: message.bizJid,
				id: message.id,
				messageVersion: 1
			}
		} else if (hasOptionalProperty(message, 'shopSurface')) {
			interactiveMessage.shopStorefrontMessage = {
				surface: message.shopSurface as unknown as proto.Message.InteractiveMessage.ShopMessage.Surface,
				id: message.id,
				messageVersion: 1
			}
		}
		if (hasOptionalProperty(message, 'text')) {
			interactiveMessage.body = { text: message.text }
		} else {
			if (hasOptionalProperty(message, 'caption')) {
				const isValidHeader = hasValidInteractiveHeader(m)
				if (!isValidHeader) {
					throw new Boom('Invalid media type for interactive message header', { statusCode: 400 })
				}
				interactiveMessage.header = {
					title: message.title || '',
					subtitle: message.subtitle || '',
					hasMediaAttachment: isValidHeader
				}
				interactiveMessage.body = { text: message.caption }
			}
			// NOTE: the reference also sets interactiveMessage.jpegThumbnail
			// from message.thumbnail, but neither proto defines that field on
			// InteractiveMessage, so it is dropped on encode — omitted here.
			if (interactiveMessage.header) {
				Object.assign(interactiveMessage.header, m)
			}
		}
		if (hasOptionalProperty(message, 'audioFooter')) {
			const { audioMessage } = await prepareWAMessageMedia({ audio: message.audioFooter! }, options)
			interactiveMessage.footer = {
				audioMessage,
				hasMediaAttachment: true
			}
		} else if (hasOptionalProperty(message, 'footer')) {
			interactiveMessage.footer = { text: message.footer }
		}
		m = { interactiveMessage }
	}

	// View-once text (and media) in the V2 envelope: the official client sends
	// viewOnceMessageV2 — or the voice-note-capable viewOnceMessageV2Extension —
	// with the viewOnce flag on the inner message itself. The old v1 envelope is
	// kept for plain `viewOnce`, which predates view-once text.
	if (
		(hasOptionalProperty(message, 'viewOnceV2') && !!message.viewOnceV2) ||
		(hasOptionalProperty(message, 'viewOnceV2Extension') && !!message.viewOnceV2Extension)
	) {
		if (m.extendedTextMessage) {
			m.extendedTextMessage.viewOnce = true
		} else if (m.imageMessage) {
			m.imageMessage.viewOnce = true
		} else if (m.videoMessage) {
			m.videoMessage.viewOnce = true
		} else if (m.ptvMessage) {
			m.ptvMessage.viewOnce = true
		} else if (m.audioMessage) {
			m.audioMessage.viewOnce = true
		}

		if (hasOptionalProperty(message, 'viewOnceV2') && !!message.viewOnceV2) {
			m = { viewOnceMessageV2: { message: m } }
		} else {
			m = { viewOnceMessageV2Extension: { message: m } }
		}
	} else if (hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce) {
		m = { viewOnceMessage: { message: m } }
	}


	if (
		(hasOptionalProperty(message, 'mentions') && message.mentions?.length) ||
		(hasOptionalProperty(message, 'mentionAll') && message.mentionAll)
	) {
		const target = m.documentWithCaptionMessage?.message ?? m
		const messageType = Object.keys(target)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = target[messageType]
		if (key && 'contextInfo' in key) {
			key.contextInfo = key.contextInfo || {}
			if (message.mentions?.length) {
				key.contextInfo.mentionedJid = message.mentions
			}

			if (message.mentionAll) {
				key.contextInfo.nonJidMentions = 1
			}
		} else if (key!) {
			key.contextInfo = {
				mentionedJid: message.mentions,
				nonJidMentions: message.mentionAll ? 1 : 0
			}
		}
	}

	if (hasOptionalProperty(message, 'edit')) {
		m = {
			protocolMessage: {
				key: message.edit,
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if (hasOptionalProperty(message, 'contextInfo') && !!message.contextInfo) {
		const target = m.documentWithCaptionMessage?.message ?? m
		const messageType = Object.keys(target)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = target[messageType]
		if ('contextInfo' in key! && !!key.contextInfo) {
			key.contextInfo = { ...key.contextInfo, ...message.contextInfo }
		} else if (key!) {
			key.contextInfo = message.contextInfo
		}
	}

	if (m.stickerMessage?.audioMessage && !canCarryStickerSound(options.jid)) {
		// only a forward gets here; WA Web forwards the sticker without its sound
		delete m.stickerMessage.audioMessage
	}

	m = wrapSoundSticker(m)

	if (hasOptionalProperty(message, 'albumParentKey') && !!message.albumParentKey) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
				parentMessageKey: message.albumParentKey
			}
		}
	}

	if (shouldIncludeReportingToken(m)) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	return WAProto.Message.create(m)
}

export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent
) => {
	// set timestamp to now
	// if not specified
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const innerMessage = normalizeMessageContent(message)!
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options

	const isNewsletter = isJidNewsletter(jid)
	const quotedChat = quoted?.key.remoteJid
	// WA Web only lets a channel post quote the same channel, so a quote from another chat is left out
	const canQuote = !isNewsletter || !quotedChat || jidNormalizedUser(quotedChat) === jidNormalizedUser(jid)

	// plain text has nowhere to carry the quote, so send it as extended text like sendMessage does
	if (quoted && canQuote && typeof innerMessage.conversation === 'string') {
		innerMessage.extendedTextMessage = { text: innerMessage.conversation }
		delete innerMessage.conversation
	}

	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>

	if (quoted && canQuote) {
		// WAWebMsgModelUtils.getQuotedParticipantForContextInfo sets participant to the channel JID for channel posts,
		// and WAWebNewsletterSendMsgActionUtils.validateMsgDataForMsgSend rejects any other participant.
		const participant = isNewsletter
			? jid
			: isJidNewsletter(quotedChat ?? undefined)
				? quotedChat
				: quoted.key.fromMe
					? userJid // TODO: Add support for LIDs
					: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)!
		const msgType = getContentType(quotedMsg)!
		// strip any redundant properties
		quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] })

		// copy the quoted payload so stripping its context leaves the caller's message as it was
		const quotedContent = quotedMsg[msgType]
		if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
			const copy = { ...quotedContent }
			delete copy.contextInfo
			quotedMsg = proto.Message.create({ [msgType]: copy })
		}

		// WA Web quotes a sound sticker without its sound (WAWebStickersGenerateStickerMessageProto)
		if (quotedMsg.stickerMessage?.audioMessage) {
			quotedMsg.stickerMessage = { ...quotedMsg.stickerMessage, audioMessage: undefined }
		}

		const contextInfo: proto.IContextInfo =
			('contextInfo' in innerMessage[key]! && innerMessage[key]?.contextInfo) || {}
		contextInfo.participant = jidNormalizedUser(participant!)
		contextInfo.stanzaId = quoted.key.id
		contextInfo.quotedMessage = quotedMsg

		// WAWebMsgModel.msgContextInfo only sets remoteJid when the quote comes from another chat
		// (a group or status quoted in a private reply). A device suffix or the LID/PN alias of
		// the same 1:1 chat is not another chat, and mobile clients drop the quote when it is set.
		const isSameChat = [quotedChat, quoted.key.remoteJidAlt].some(
			chat => !!chat && jidNormalizedUser(chat) === jidNormalizedUser(jid)
		)
		if (quotedChat && !isSameChat) {
			contextInfo.remoteJid = quotedChat
		}

		if (contextInfo && innerMessage[key]) {
			/* @ts-ignore */
			innerMessage[key].contextInfo = contextInfo
		}
	}

	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		/* @ts-ignore */
		innerMessage[key].contextInfo = {
			...((innerMessage[key] as any).contextInfo || {}),
			expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
			//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
		}
	}

	// an already wrapped post (e.g. a stored one being regenerated) is still a post, not an addon
	const isGroupStatusPost = !!options.groupStatus && (hasGroupStatusWrapper(message) || !isGroupStatusAddon(message))
	if (options.groupStatus) {
		if (!isJidGroup(jid)) {
			throw new Boom('Group statuses can only be sent to a group', { statusCode: 400 })
		}

		message = wrapGroupStatusMessage(message)
	}

	message = WAProto.Message.create(message)

	const messageJSON = {
		key: {
			remoteJid: jid,
			fromMe: true,
			id: options?.messageId || generateMessageIDV2()
		},
		message: message,
		messageTimestamp: timestamp,
		messageStubParameters: [],
		participant: isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined, // TODO: Add support for LIDs
		status: WAMessageStatus.PENDING
	}
	const fullMessage = WAProto.WebMessageInfo.fromObject(messageJSON) as WAMessage
	if (isGroupStatusPost) {
		fullMessage.isGroupStatus = true
	}

	return fullMessage
}

export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
}

/** Get the key to access the true type of content */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (content) {
		const keys = Object.keys(content)
		const key = keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage')
		return key as keyof typeof content
	}
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!

	function getFutureProofMessage(message: typeof content) {
		return (
			message?.ephemeralMessage ||
			message?.viewOnceMessage ||
			message?.documentWithCaptionMessage ||
			message?.viewOnceMessageV2 ||
			message?.viewOnceMessageV2Extension ||
			message?.editedMessage ||
			message?.associatedChildMessage ||
			message?.pollCreationOptionImageMessage ||
			message?.groupStatusMessage ||
			message?.groupStatusMessageV2 ||
			// sound stickers: a stickerMessage carrying an audioMessage, wrapped so older clients skip it
			message?.audioStickerMessage
		)
	}
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	const extractFromTemplateMessage = (
		msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
	) => {
		if (msg.imageMessage) {
			return { imageMessage: msg.imageMessage }
		} else if (msg.documentMessage) {
			return { documentMessage: msg.documentMessage }
		} else if (msg.videoMessage) {
			return { videoMessage: msg.videoMessage }
		} else if (msg.locationMessage) {
			return { locationMessage: msg.locationMessage }
		} else {
			return {
				conversation:
					'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
			}
		}
	}

	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	// reply buttons and native flow carry their media in the interactive header
	const header = content?.interactiveMessage?.header
	if (header?.imageMessage) {
		return { imageMessage: header.imageMessage }
	} else if (header?.videoMessage) {
		return { videoMessage: header.videoMessage }
	} else if (header?.documentMessage) {
		return { documentMessage: header.documentMessage }
	}

	return content
}

/**
 * Returns the device predicted by message ID
 */
export const getDevice = (id: string) =>
	/^3A.{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/** Upserts a receipt in the message */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/** Update the message with a new reaction */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Update the message with a new poll update */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/** Update the message with a new event response */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)

	const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID)
	responses.push(update)

	msg.eventResponses = responses
}

type VoteAggregation = {
	name: string
	voters: string[]
}

/**
 * Aggregates all poll updates in a poll.
 * @param msg the poll creation message
 * @param meId your jid
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
) {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		message?.pollCreationMessageV5?.options ||
		message?.pollCreationMessageV6?.options ||
		[]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString('base64')
			acc[hash] = {
				name: opt.optionName || '',
				voters: []
			}
			return acc
		},
		{} as { [_: string]: VoteAggregation }
	)

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote) {
			continue
		}

		for (const option of vote.selectedOptions || []) {
			const hash = Buffer.from(option).toString('base64')
			let data = voteHashMap[hash]
			if (!data) {
				voteHashMap[hash] = {
					name: 'Unknown',
					voters: []
				}
				data = voteHashMap[hash]
			}

			voteHashMap[hash]!.voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

type ResponseAggregation = {
	response: string
	responders: string[]
}

/**
 * An entry of `eventResponses`. Live responses from `messages.update` carry the
 * decrypted EventResponseMessage under `response`; responses from history sync
 * follow the proto and carry it under `eventResponseMessage`.
 */
type EventResponseEntry = proto.IEventResponse & {
	response?: proto.Message.IEventResponseMessage | null
}

const EVENT_RESPONSE_NAMES: { [T in proto.Message.EventResponseMessage.EventResponseType]?: string } = {
	[proto.Message.EventResponseMessage.EventResponseType.GOING]: 'GOING',
	[proto.Message.EventResponseMessage.EventResponseType.NOT_GOING]: 'NOT_GOING',
	[proto.Message.EventResponseMessage.EventResponseType.MAYBE]: 'MAYBE'
}

/**
 * Aggregates all event responses in an event message.
 * @param msg the event creation message
 * @param meId your jid
 * @returns A list of response types & their responders
 */
export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
) {
	const responseMap: { [_: string]: ResponseAggregation } = {}
	for (const type of Object.values(EVENT_RESPONSE_NAMES)) {
		responseMap[type] = {
			response: type,
			responders: []
		}
	}

	for (const update of (eventResponses || []) as EventResponseEntry[]) {
		const responseType = (update.response ?? update.eventResponseMessage)?.response
		const name = responseType === null || responseType === undefined ? undefined : EVENT_RESPONSE_NAMES[responseType]
		if (name) {
			responseMap[name]!.responders.push(getKeyAuthor(update.eventResponseMessageKey, meId))
		}
	}

	return Object.values(responseMap)
}

/** Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: { [id: string]: { jid: string; participant: string | undefined; messageIds: string[] } } = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (!fromMe) {
			const uqKey = `${remoteJid}:${participant || ''}`
			if (!keyMap[uqKey]) {
				keyMap[uqKey] = {
					jid: remoteJid!,
					participant: participant!,
					messageIds: []
				}
			}

			keyMap[uqKey].messageIds.push(id!)
		}
	}

	return Object.values(keyMap)
}

type DownloadMediaMessageContext = {
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads the given message. Throws an error if it's not a media message
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const result = await downloadMsg().catch(async error => {
		// the media fetch throws a Boom, which carries the HTTP status on output.statusCode
		const status = error?.output?.statusCode ?? error?.status
		if (ctx && typeof status === 'number' && REUPLOAD_REQUIRED_STATUS.includes(status)) {
			ctx.logger.info({ key: message.key }, 'sending reupload media request...')
			// request reupload
			message = await ctx.reuploadRequest(message)
			const result = await downloadMsg()
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = contentType?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		let download: DownloadableMessage
		const stickerPack = contentType === 'stickerPackMessage' ? mContent.stickerPackMessage : undefined
		if (stickerPack) {
			// the pack's ZIP has only a directPath; its thumbnail shares the media key but has its own HKDF info
			download = stickerPack
			mediaType = 'sticker-pack'
		} else if (!media || typeof media !== 'object' || (!('url' in media) && !('thumbnailDirectPath' in media))) {
			throw new Boom(`"${contentType}" message is not a media message`)
		} else if ('thumbnailDirectPath' in media && !('url' in media)) {
			download = {
				directPath: media.thumbnailDirectPath,
				mediaKey: media.mediaKey
			}
			mediaType = 'thumbnail-link'
		} else {
			download = media
		}

		const stream = await downloadContentFromMessage(download, mediaType, options)
		if (type === 'buffer') {
			const bufferArray: Buffer[] = []
			for await (const chunk of stream) {
				bufferArray.push(chunk)
			}

			return Buffer.concat(bufferArray)
		}

		return stream
	}
}

/**
 * Whether the outgoing content is view once media (image, video, round video or audio).
 * WA Web tags these sends with a `<meta view_once="true"/>` stanza node.
 * Looks through a disappearing message wrapper. View once wrappers around
 * anything else (e.g. buttons wrapped so they render) don't count.
 */
export const isViewOnceMessage = (content: WAMessageContent | null | undefined) => {
	const inner = content?.ephemeralMessage?.message ?? content
	const wrapped = (inner?.viewOnceMessage || inner?.viewOnceMessageV2 || inner?.viewOnceMessageV2Extension)?.message
	return !!(wrapped?.imageMessage || wrapped?.videoMessage || wrapped?.ptvMessage || wrapped?.audioMessage)
}


/**
 * Media kinds a view once message can carry. `ptv` is a round video; it
 * decrypts with the video keys, like `video`.
 */
export type ViewOnceMediaType = 'image' | 'video' | 'audio' | 'document' | 'ptv'

export type ExtractedViewOnceMedia = {
	/** the inner media message (imageMessage / videoMessage / ...) */
	media: DownloadableMessage & Record<string, any>
	/** media kind, for the download path */
	mediaType: ViewOnceMediaType
	/** true when the content arrived inside a view once wrapper, or the inner media itself carries the viewOnce flag */
	isViewOnce: boolean
}

const VIEW_ONCE_MEDIA: Record<string, ViewOnceMediaType> = {
	imageMessage: 'image',
	videoMessage: 'video',
	audioMessage: 'audio',
	documentMessage: 'document',
	ptvMessage: 'ptv'
}

/**
 * Unwrap a message down to view once media, if it carries any.
 *
 * Peels disappearing-message wrappers and view once wrappers (V1, V2 and
 * V2Extension, nested up to 5 deep) plus documentWithCaptionMessage, then
 * returns the inner media message. Unlike `isViewOnceMessage` — which only
 * looks one disappearing layer deep and only counts image/video/round-video/
 * audio, because it drives the `<meta view_once>` tag on sends — this also
 * counts document view once, and a bare media message carrying the `viewOnce`
 * flag itself (e.g. a copy restored from a store, where the wrapper was
 * already stripped).
 *
 * Returns undefined when the content holds no media at all.
 */
export const extractViewOnceMedia = (content: WAMessageContent | null | undefined): ExtractedViewOnceMedia | undefined => {
	if (!content) {
		return undefined
	}

	// did the content arrive inside a view once wrapper at any depth?
	const seenWrapper = (node: WAMessageContent | null | undefined, depth = 0): boolean => {
		if (!node || depth > 5) {
			return false
		}

		if (node.viewOnceMessage?.message || node.viewOnceMessageV2?.message || node.viewOnceMessageV2Extension?.message) {
			return true
		}

		return seenWrapper(node.ephemeralMessage?.message, depth + 1)
	}

	const wrapped = seenWrapper(content)
	const inner = normalizeMessageContent(content)
	if (!inner) {
		return undefined
	}

	const innerType = getContentType(inner)
	if (!innerType) {
		return undefined
	}

	const mediaType = VIEW_ONCE_MEDIA[innerType]
	if (!mediaType) {
		return undefined
	}

	const media = inner[innerType] as ExtractedViewOnceMedia['media']
	const isViewOnce = wrapped || media?.viewOnce === true
	return { media, mediaType, isViewOnce }
}
/**
 * Download a view once photo/video/voice note/document/round video.
 *
 * This is the one-call path bots need for view once recovery: it unwraps the
 * message, checks it really is view once media, and downloads it. It closes
 * two gaps over `downloadMediaMessage` alone:
 *
 * - a view once that arrived with a media key but no URL/directPath (the
 *   sender's device has not served the file yet) is re-requested first via
 *   `ctx.reuploadRequest` — `downloadMediaMessage` throws before it can
 *   reupload when there is no URL at all, so without this the media is
 *   unrecoverable even though the sender could still serve it.
 * - the view once check itself: `isViewOnceMessage` is the send-path check
 *   (one disappearing layer, no documents), so recovery uses the wider
 *   `extractViewOnceMedia` instead.
 *
 * Throws a Boom (400) when the message is not view once media, or when it
 * has no download URL and no `reuploadRequest` was supplied to ask the
 * sender's device to re-serve it. Expired links are still handled by
 * `downloadMediaMessage` itself, which reuploads and retries.
 */
export const downloadViewOnceMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const extracted = extractViewOnceMedia(message.message)
	if (!extracted?.isViewOnce) {
		throw new Boom('message is not a view once media message', { statusCode: 400, data: message })
	}

	const { media } = extracted
	if (!media.url && !media.directPath) {
		if (!media.mediaKey || !ctx?.reuploadRequest) {
			throw new Boom(
				'view once media has no download URL; pass reuploadRequest (sock.updateMediaMessage) to ask the sender to re-serve it',
				{ statusCode: 400, data: message }
			)
		}

		ctx.logger.info({ key: message.key }, 'view once media has no URL, requesting re-upload...')
		message = await ctx.reuploadRequest(message)
	}

	return downloadMediaMessage(message, type, options, ctx)
}
/** Checks whether the given message is a media message; if it is returns the inner content */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}
