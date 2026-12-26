# wolfsocket

`wolfsocket` is a WhatsApp Web library maintained by **WOLF TECH** (version **1.1.10**), forked from [Baileys](https://github.com/WhiskeySockets/Baileys) **v7.3.0**. It keeps the upstream API and adds the pieces bots actually need on top: view-once downloads, app-state patches (mute, archive, pin) that work with the phone's sync key, chat themes and wallpapers, group-status messages, enhanced sticker fields, and native WhatsApp table rendering for Markdown AI responses.

## Installation

```bash
npm install wolfsocket
```

The package is ESM and requires Node.js 20 or newer. Optional peer `jimp` accepts both `^0.16.13` (bots on the classic API) and `^1.6.1`, so fresh installs no longer need `--legacy-peer-deps`.

## Quick start

```js
import makeWASocket, { useMultiFileAuthState } from 'wolfsocket'

const { state, saveCreds } = await useMultiFileAuthState('auth_info')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

## Linking & testing

`Example/qr-link.ts` is a QR link runner for testing against a real phone.
It prints the pairing QR to the terminal and also writes it as
`baileys_auth_info/qr.png`, so it can be shared as an image:

```bash
npx tsx ./Example/qr-link.ts
```

Scan it with WhatsApp > Settings > Linked devices > Link a device. The
session is stored in `baileys_auth_info/` (gitignored) and is never cleared
by the script — on close it reconnects unless logged out. QRs live 60s for
the first one, then 20s each, so share the image quickly; a pairing code is
the fallback if scanning keeps failing.

`Example/test-group-archive.ts` tests group archiving end to end: it
resolves a group from an invite link, code, or JID, joins via invite if
needed, sends one test message, then calls
`sock.archiveChat(jid, true, [that message])` and waits for the
`chats.update` event confirming `archived: true`:

```bash
npx tsx ./Example/test-group-archive.ts <invite-code | invite-link | group-jid>
```

Unarchive the same group with `Example/test-group-unarchive.ts`
(defaults to the WolfSocket test group, or pass a JID):

```bash
npx tsx ./Example/test-group-unarchive.ts [group-jid]
```

Download a view-once sent to the group with
`Example/test-view-once-download.ts` (waits up to 10 minutes; send the
view-once after it is running and don't open it on the phone first):

```bash
npx tsx ./Example/test-view-once-download.ts [group-jid]
```

Pass `any` instead of a JID to watch all chats. A played-receipt
variant, `Example/test-view-once-played.ts`, sends `read` + `played`
receipts on the stub and keeps waiting for the content — same usage.

If view-onces only arrive as empty stubs, connect with an Android
browser identity instead — `Example/test-view-once-android.ts` is the
same test with `browser: Browsers.android('Chrome')`. That is what
made the live test pass: a Mac/Chrome companion only gets stubs, an
Android one gets the full view-once.

### Chat themes

Change a chat's colour scheme and wallpaper for everyone in a group
or a DM:

```ts
// colour scheme, by theme name (normalised to Royal-Blue@Tonal)
await sock.sendMessage(jid, { chatTheme: { chatThemeId: 'Royal-Blue' } })
// or the complete colour-scheme id
await sock.setGroupColorScheme(jid, 'Royal-Blue@Tonal', {
  scope: 'everyone',
  allowUnverifiedPartialUpdate: true
})
// custom wallpaper from a file, URL or Buffer
await sock.setGroupWallpaper(jid, './wallpaper.jpg')
// back to WhatsApp's default wallpaper
await sock.resetGroupWallpaper(jid)
// remove the theme entirely
await sock.clearChatTheme(jid)
```

The DM equivalents are `setDirectChatWallpaper`,
`resetDirectChatWallpaper` and `setDirectChatColorScheme`. A
`scope: 'me'` change is refused — it is a client-local setting with
no verified protocol operation. A resolved call only confirms the
stanza was written to the socket; check the phone for the result.
Test it live with `Example/test-chat-theme.ts`.

To try it by typing in the group, run the command bot:

```bash
npx tsx ./Example/theme-command.ts
```

Then in the WolfSocket group (or the DM with the second account):

```
.theme red            set the colour scheme
.theme list           show the colour schemes
.theme clear          remove the theme
.wallpaper            set the wallpaper from the attached photo,
                      or reply to a photo with .wallpaper
.wallpaper reset      back to the default wallpaper
.mute [minutes]       mute this chat (default 60)
.unmute              unmute this chat
.theme help           show the commands in the chat
```

Colour names: royal-blue, red, emerald, green, pink, purple,
default — or a full id like `Royal-Blue@Tonal`. Only the owner's
accounts can run commands, and the bot replies in the chat to
confirm.

### Mute / unmute chats

Mute a group or DM with `chatModify` — a server-side app-state
patch, so the phone shows the muted bell and stops notifying until
the mute ends:

```ts
// mute for one hour (mute is an absolute end timestamp)
await sock.chatModify({ mute: Date.now() + 60 * 60_000 }, jid)
// unmute
await sock.chatModify({ mute: null }, jid)
```

The socket echoes the change back as `chats.update` with
`muteEndTime` set (or `null` after unmuting). Live-tested
2026-11-28: muted the WolfSocket group for 60 minutes, confirmed
the echo, then unmuted and confirmed `muteEndTime: null`.
Try it from the chat with the command bot (`.mute [minutes]`,
`.unmute`), or with `Example/test-mute-group.ts mute [minutes]`
/ `unmute`.

Download any normal media sent to the group with
`Example/test-media-download.ts`:

```bash
npx tsx ./Example/test-media-download.ts [group-jid]
```

## View-once media

A view-once arrives as an envelope around the real media. Unwrap it
with `extractViewOnceMedia`, then download it with
`downloadViewOnceMessage`:

```ts
import { extractViewOnceMedia, downloadViewOnceMessage } from 'wolfsocket'

const extracted = extractViewOnceMedia(msg.message)
if (!extracted?.isViewOnce) return

const buffer = await downloadViewOnceMessage(msg, 'buffer', {}, {
	logger: { level: 'silent' },
	reuploadRequest: sock.updateMediaMessage
})
// buffer is the image / video / audio bytes
```

`downloadViewOnceMessage` re-requests the file from the sender when
the message arrived without a download URL — that is what
`reuploadRequest` is for.

### Android identity

A desktop browser identity only receives view-once as content-less
stubs: no media key, no URL, nothing to download. Connect with an
Android identity and the full view-once arrives:

```ts
import makeWASocket, { Browsers } from 'wolfsocket'
const sock = makeWASocket({ auth: state, browser: Browsers.android('Chrome') })
```

Live-tested 2026-11-28: a Mac/Chrome companion only got stubs, an
Android one got the full view-once. The test scripts are
`Example/test-view-once-download.ts` and
`Example/test-view-once-android.ts`.

### Cache on arrival

The message store is wiped on restart, and the quoted copy inside a
reply is stripped of media keys, so neither is reliable when you want
the media later — for example, replying to a view-once to retrieve
it. The reliable pattern is to save the media the moment it arrives:
download it in the `messages.upsert` handler and store it keyed by
the message's stanza ID, then read it back by that ID when asked.

## App-state patches (mute, archive, pin)

Mute, archive, chat pin, clear and delete are not message sends —
they are encrypted app-state patches. The phone and the companion
both keep a copy of the app state, and every patch is encrypted with
the 32-byte app-state sync key. Without the right key the server
rejects the patch and can log the session out, so getting the key
right is the whole job.

### The sync key

The key's ID lives in `creds.myAppStateKeyId`; the key itself lives
in the auth store under the type `'app-state-sync-key'`:

```ts
const getAppStateSyncKey = async (keyId: string) => {
	const { [keyId]: key } = await authState.keys.get('app-state-sync-key', [keyId])
	return key
}
```

The key arrives from the phone in an `APP_STATE_SYNC_KEY_SHARE`
protocol message. The library stores it in the key store and emits
`creds.update` with the new `myAppStateKeyId`, so the session file
picks it up. If a key arrives while some collections are blocked on
a missing key, those collections are re-synced — the same
blocked-then-retry behaviour WhatsApp Web has.

If the stored key for the current ID is missing on connect (for
example, a session created before the key was shared), ask the phone
for it once with `makeSyncKeyAutoResolver`:

```ts
import { makeSyncKeyAutoResolver } from 'wolfsocket'

const resolveSyncKey = makeSyncKeyAutoResolver({
	authState: state,
	requestKey: sock.requestAppStateSyncKey
})
await resolveSyncKey() // 'present' | 'requested' | 'no-id' | 'already-asked' | 'failed'
```

A failed ask is not remembered, so the next connect tries again.

### Archive / unarchive

```ts
// lastMessages: the chat's recent messages, latest first —
// required for the archive patch (same as clear/delete)
await sock.archiveChat(jid, true, lastMessages)
await sock.archiveChat(jid, false, lastMessages)
```

### Mute / unmute

Mute is an absolute end timestamp in a patch:

```ts
await sock.chatModify({ mute: Date.now() + 60 * 60_000 }, jid) // mute 1 hour
await sock.chatModify({ mute: null }, jid)                      // unmute
```

The socket echoes the change back as `chats.update` with
`muteEndTime` set (or `null` after unmuting).

### Pin / unpin a message

```ts
// duration in seconds: 86400 (24h), 604800 (7d) or 2592000 (30d)
await sock.pinMessage(jid, msg.key, 86400)
await sock.unpinMessage(jid, msg.key)
```

The message must exist in the chat first — pinning a message that
is not there gets the account flagged, so the call refuses it
instead of sending.

### The generic patch

Everything above goes through `chatModify`, which turns a
modification into an app patch and encrypts it with the sync key:

```ts
const chatModify = (mod: ChatModification, jid: string) => {
	const patch = chatModificationToAppPatch(mod, jid)
	return appPatch(patch)
}
```

Test the archive flow end to end with
`Example/test-group-archive.ts` / `test-group-unarchive.ts`, mute
with `Example/test-mute-group.ts`, and view-once with
`Example/test-view-once-download.ts`.

## Native Markdown tables

Send an AI response containing Markdown pipe tables through `markdownTable`. WhatsApp renders each detected table with its native rich-table interface while preserving surrounding prose.

```js
const aiResponse = `Current plans:

| Plan | Storage | Price |
| --- | ---: | ---: |
| Basic | 10 GB | $5 |
| Pro | 100 GB | $15 |

Choose the plan that works for you.`

await sock.sendMessage(jid, {
	markdownTable: aiResponse,
	tableTitle: 'Plan comparison'
})
```

Supported behavior:

- Multiple tables in one response
- Text before, between, and after tables
- Native heading and data rows
- Escaped pipe characters (`\|`)
- Optional title for the first table
- Validation that every row has the same number of columns

The lower-level helpers are also exported:

```js
import { parseMarkdownTables, markdownToAIRichResponse } from 'wolfsocket'

const submessages = parseMarkdownTables(markdown, { title: 'Results' })
const richResponse = markdownToAIRichResponse(markdown, { title: 'Results' })
```

## Article cards

Send a WhatsApp external-ad reply card with `sock.sendArticleCard()`. The card metadata is encoded in `contextInfo.externalAdReply`.

```js
await sock.sendArticleCard(jid, {
	text: 'Learn more in these articles:',
	title: 'How to create and share a status',
	body: 'WhatsApp Help Center',
	url: 'https://faq.whatsapp.com/123456',
	thumbnailUrl: 'https://example.com/help-center.png',
	mediaType: 1,
	renderLargerThumbnail: true,
	showAdAttribution: true
})
```

`text`, `body`, and `thumbnailUrl` are optional. `mediaType` accepts the protobuf image (`1`) or video (`2`) value. WhatsApp controls the final card appearance and attribution label.

## Group status

`sendGroupStatus()` posts an update visible only inside a particular WhatsApp group. The group JID must end in `@g.us`.

```js
await sock.sendGroupStatus(groupJid, { text: 'Hello, group!' })

await sock.sendGroupStatus(groupJid, {
	image: imageBuffer,
	caption: 'New image'
})

await sock.sendGroupStatus(groupJid, {
	video: videoBuffer,
	caption: 'New video'
})

await sock.sendGroupStatus(groupJid, {
	audio: audioBuffer,
	mimetype: 'audio/ogg; codecs=opus',
	ptt: true
})

await sock.sendGroupStatus(groupJid, { sticker: stickerBuffer })
```

### `sock.sendGroupStatus(jid, content)`

| Parameter | Type | Description |
| --- | --- | --- |
| `jid` | `string` | Target group JID (`...@g.us`) |
| `content` | `AnyMessageContent` | Content accepted by `sock.sendMessage()` |

Returns a `Promise<WAMessage>` containing the sent message key.

## Meta AI in groups

Meta AI can join a group as a participant under its bot identity, `867051314767696@bot` (exported as `META_AI_BOT_JID`; `META_AI_JID` is its phone-number identity for 1:1 chats and mentions). The linked account generally needs to be a group admin, and availability is account/region gated by WhatsApp.

```js
const { status, added, alreadyMember } = await sock.addMetaAIToGroup(groupJid)
// status '200' + added, '409' + alreadyMember, anything else is a refusal
// ('403' gated/refused, '401' not admin) — refusals return, they do not throw

const { removed } = await sock.removeMetaAIFromGroup(groupJid)

const present = await sock.isMetaAIInGroup(groupJid)
```

One quirk to know: the group-info IQ **omits the `@bot` participant** from its participant list, so Meta AI never appears in `groupMetadata().participants` — only the server-reported `size` counts it (live: size 3, 2 listed). `isMetaAIInGroup()` works around that (listed bot identity, or `size` greater than the listed count), which makes it a heuristic; `addMetaAIToGroup()` returning `alreadyMember` is the server's own definitive answer.

## Enhanced sticker fields

The regular message API supports additional sticker properties represented by the current WhatsApp protobuf:

```js
await sock.sendMessage(jid, {
	sticker: webpBuffer,
	isAiSticker: true,
	isAvatar: false,
	isLottie: false,
	accessibilityLabel: 'AI-generated sticker'
})
```

These fields do not convert a WebP file into WhatsApp's signed premium `application/was` sticker format.

### Stickers with sound

```js
await sock.sendMessage(jid, { sticker: webpBuffer, sound: opusBuffer })
```

The sticker must be a real WebP (static or animated both work) and the sound Ogg Opus or MP4/M4A, at most 1 MB and 30 seconds. A PNG/JPEG sticker is rejected with a 400 before upload — WhatsApp only renders WebP stickers, so a renamed PNG would arrive broken with no sound. Dimensions are read from the WebP header when not set. Not available in channels, statuses or bot chats.

### Sticker reactions

React to a message with a sticker instead of an emoji. On the wire it is a plain `stickerMessage` whose `messageContextInfo` carries a `STICKER_ANNOTATION` (11) message association pointing at the reacted-to message — the shape WhatsApp itself uses.

```js
await sock.sendStickerReaction(jid, message.key, webpBuffer)
// or the content form:
await sock.sendMessage(jid, { stickerReact: { key: message.key, sticker: webpBuffer } })
```

The sticker takes the same enhanced fields as sticker content (`isAnimated`, `isAiSticker`, `accessibilityLabel`, dimensions). The key's chat must match the destination. Incoming sticker reactions arrive as ordinary sticker messages; read the target from `message.messageContextInfo.messageAssociation.parentMessageKey` when `associationType` is 11.

### Linked text (experimental)

Blue clickable label with a hidden URL, via the AI rich-response envelope:

```js
await sock.sendMessage(jid, { linkedText: 'Visit [ProwlPay](https://prowlpay.co.ke) for more info' })
```

Android renders `ProwlPay` blue and clickable; WhatsApp Web shows the raw Markdown. There is no true inline-link entity for normal numbers — this is client-gated rendering, so treat it as experimental.

### Copy-code offer cards

A text-only `cta_copy` button is adapted per device: phones get a `limited_time_offer` copy card, linked devices keep the `cta_copy` button. A message that already carries `limited_time_offer` (for example via `limitedTimeOffer`) is sent unwrapped with any duplicate same-code `cta_copy` removed. Note that live checks from a consumer (non-business) sender saw no offer card render on the receiving phone in any variant, so card display may be commerce-gated on the sender — the payload is shaped correctly, but do not rely on the card appearing for consumer accounts.

### Profile About

`sock.updateProfileStatus(text)` dual-writes: MEX `xwa2_update_text_status` plus the legacy `xmlns="status"` IQ, because phones still read About from the legacy store while MEX writes a separate text-status store. `sock.fetchStatus(jid)` reads the legacy About; `sock.fetchTextStatus(jid)` reads the MEX text-status store.

## Differences from upstream Baileys

- View-once downloads: `extractViewOnceMedia()` and `downloadViewOnceMessage()` (with `reuploadRequest` for sender re-request), plus the documented Android-identity requirement — desktop identities only receive stubs.
- App-state patches that work with the phone's sync key: `archiveChat()`, `chatModify()` (mute, clear, delete, pin), `pinMessage()` / `unpinMessage()` with the 24h / 7d / 30d durations, and `makeSyncKeyAutoResolver()` which asks the phone for a missing sync key once on connect. Blocked collections re-sync when the key arrives.
- Chat themes and wallpapers: `setGroupColorScheme()`, `setGroupWallpaper()`, `resetGroupWallpaper()`, `clearChatTheme()` and the DM equivalents.
- Adds `sock.sendGroupStatus()` for text and media group-status updates.
- Meta AI group membership: `addMetaAIToGroup()`, `removeMetaAIFromGroup()`, `isMetaAIInGroup()` and the `META_AI_BOT_JID` constant.
- Adds Markdown-to-native-table parsing through the `markdownTable` message property.
- Adds `sock.sendArticleCard()` for external-ad reply article cards.
- Exports `parseMarkdownTables()` and `markdownToAIRichResponse()`.
- Supports enhanced sticker protobuf fields.
- Fixes media stanza detection required by group-status messages.
- Channel status suite: `sendChannelStatus()`, `newsletterSendStatus()` (with server-id echo), `newsletterReactStatus()`, `newsletterFetchStatus()` and responses, plus the `newsletter.status` event.
- Channel scheduling (`newsletterScheduleChannelPost()` and friends), channel poll votes (`newsletterSendPollVote()`), and newsletter directory search/list.
- Channel posts: `newsletterFetchMessages()` actually fetches posts (parsed records with `serverId` for `newsletterReactMessage()`), `newsletterFetchMessageUpdates()` for view/reaction counters, and the `newsletter.live-update` event after `subscribeNewsletterUpdates()`.
- Spam reporting (`reportSpam()` and per-target variants), payments (`requestPayment()`, `sendPayment()`, invites), and chat wrappers (`clearChat()`, `deleteChat()`, `pinChat()`, `updatePrivacySettings()`, `updateStatusDistributionMode()`).
- Username extras (`checkUsernameMulti()`, `getUsernameRecommendations()`) on top of upstream's username suite; wolfsocket's older username names remain as aliases.
- `sendGroupStatus()` and `sendStickerPack()` remain, now aliased onto upstream's group-status send option and sticker-pack content.

All other standard Baileys APIs remain available.

## Security

**1.1.2 rebases wolfsocket onto upstream Baileys v7.3.0** (libsignal 7,
baileys-core, protococktail), including the v7.0.2 and v7.2.2 security
fixes. 1.1.1 was the security patch release on the old base.
See [CHANGELOG.md](./CHANGELOG.md) for details and breaking changes.

## License

MIT. See [LICENSE](./LICENSE). The original Baileys copyright notice is preserved. Modifications by Briton Kiplangat (Silent Wolf) / WOLF TECH are licensed under the same terms.
