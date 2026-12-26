# Changelog

## 1.1.10 (2026-12-26) — jimp peer fix, sticker-annotation meta, linkedText

- **Fresh installs fixed:** optional peer `jimp` widened from `^1.6.1`
  to `^0.16.13 || ^1.6.1`. Bots on classic jimp 0.16 hit `ERESOLVE`
  on panel installs and crashed with missing modules; no
  `--legacy-peer-deps` needed anymore.
- **Sticker reactions render:** relay stanza now carries
  `<meta message_association_type="sticker_annotation"/>` — without it
  the phone silently drops the annotation.
- **`linkedText` (experimental):**
  `sendMessage(jid, { linkedText: 'Visit [ProwlPay](https://prowlpay.co.ke) for more info' })`
  renders the label as a blue clickable link on Android via the AI
  rich-response envelope; WhatsApp Web shows the raw Markdown.

## 1.1.9 (2026-12-22) — sticker reactions

Community-proven shape: a sticker reaction is a plain `stickerMessage`
whose `messageContextInfo` carries a `STICKER_ANNOTATION` (11) message
association with `parentMessageKey` pointing at the reacted-to message.
There is no dedicated proto slot for it.

- **`sock.sendStickerReaction(jid, key, sticker, options?)`** and the
  content form **`sendMessage(jid, { stickerReact: { key, sticker } })`**
  (new `StickerReactOptions` type). The sticker is a regular WebP upload
  and takes the enhanced sticker fields (`isAnimated`, `isAiSticker`,
  `isAvatar`, `isLottie`, `accessibilityLabel`, dimensions).
- Guards: a missing parent key id, a key whose chat does not match the
  destination, combining `stickerReact` with an explicit `association` /
  `albumParentKey`, and scheduling a sticker reaction all throw Boom 400
  before anything is sent.
- Receive side needed no change: incoming sticker annotations decode as
  ordinary sticker messages with the association preserved on
  `messageContextInfo` (round-trip covered by tests).

## 1.1.8 (2026-12-22) — timed poll endTime fix

Live report 2026-12-22: a timed poll sent with `endTime` an hour out
rendered as already ended on the phone.

- **Proto `endTime` is unix milliseconds; the API takes seconds.** The
  seconds value was passed to the wire raw, landing the close time in
  January 1970. `generateWAMessageContent` now multiplies by 1000.
  Passing milliseconds to the API is rejected with a Boom 400
  (`poll endTime must be unix seconds, not milliseconds`) instead of
  silently producing a close date millennia out; the future check stays
  in seconds.
- **Timed / hidden-voter / add-option polls route to
  `pollCreationMessageV6`**, the slot WhatsApp itself uses for them
  (receive/decode already handled V6). Quiz polls keep their slot,
  plain single-select stays V3, announcement-group stays V2.
- Scheduled channel posts now also recognise V5/V6 polls as polls.

## 1.1.7 (2026-12-22) — Meta AI group helpers

Community-proven shape, live-checked 2026-12-22: adding Meta AI to a
group is an ordinary participant add of its bot identity
`867051314767696@bot` — '200' on a fresh group and on a group it had
been removed from, '409' while it was already a member.

- **`addMetaAIToGroup(jid)` / `removeMetaAIFromGroup(jid)`.** Typed
  wrappers over `groupParticipantsUpdate` for the bot participant.
  Add returns `{ status, added, alreadyMember }` ('200' / '409'),
  remove returns `{ status, removed }`; other statuses (e.g. '403'
  account/region gating, '401' not admin) come back as values, not
  throws. A non-`@g.us` jid throws a Boom 400 before anything is sent.
- **`isMetaAIInGroup(jid)`.** The group-info IQ omits the `@bot`
  participant from its participant children — live, a 3-member group
  with Meta AI listed 2 participants with `size` 3 — so
  `groupMetadata().participants` never contains it. This checks for a
  listed bot identity (including a LID carrying the bot's phone
  number) or `size` exceeding the listed count. That size check is a
  heuristic; `alreadyMember` from `addMetaAIToGroup()` is definitive.
- **`META_AI_BOT_JID` exported** (`867051314767696@bot`, the group
  participant identity), beside `META_AI_JID` (`13135550002@c.us`, the
  phone-number identity for 1:1 chats and mentions). Both documented.

## 1.1.6 (2026-12-22) — newsletter fetch, live updates, server_id preservation

Live channel checks on 2026-12-22 (owner channel, post ack
`server_id="104"`, reaction with that id accepted) drove this release.

- **`newsletterFetchMessages` actually fetches messages now.**
  Behavior change: it previously sent the `<message_updates>`
  view/reaction counters query (an upstream Baileys misnomer — it never
  fetched posts, returned the raw IQ node, and timed out live without a
  cursor). It now sends the whatsmeow-shaped
  `<messages type="jid" jid count before?>` IQ to the server and
  returns `{ messages, raw }` with parsed records (`serverId`, `id`,
  `type`, `messageTimestamp`, `views`, `reactions`, decoded `message`
  proto). The third argument was a `since` timestamp; it is now the
  `before` server-id cursor for paging older posts. The counters query
  moved to **`newsletterFetchMessageUpdates(jid, count, since?, after?)`**,
  which omits zero cursors (`since="0"` left the query unanswered live)
  and returns the same parsed shape.
- **`newsletter.live-update` event.** The `<live_updates>`
  notification pushed after `subscribeNewsletterUpdates()` was dropped
  with an "Unknown newsletter notification child" warning. It now emits
  `newsletter.live-update` with `{ id, messages }` parsed records.
- **Channel post echo keeps `key.server_id`.** The notification
  `<message>` echo built the upsert key from `message_id` and dropped
  `server_id`, the id reactions/deletes route by. It is now preserved
  on the key.
- **`newsletter.reaction` / `newsletter.view` gain `message_id`.**
  Their `server_id` field was mislabelled since upstream: it carries
  the notification's `message_id` attr, not the post's server id. It
  stays as a deprecated alias (same value) so consumers do not break
  silently; new code should read `message_id`.

## 1.1.5 (2026-12-22) — offer adaptation, sticker-sound validation, About dual-write

Live variant checks on 2026-12-22 drove all three fixes.

- **Explicit `limited_time_offer` no longer buried by adaptation.** A
  double-spec message (`cta_copy` button plus `limited_time_offer` in
  `messageParamsJson`) was wrapped in `documentWithCaptionMessage` for
  phones because conversion refused any custom params. It now goes out
  unwrapped, explicit params preserved, with the duplicate same-code
  `cta_copy` removed. The native-flow alias builder
  (`prepareNativeFlowButtons`) also no longer emits an empty
  `messageParamsJson: '{}'`, which read as custom params and blocked the
  `cta_copy` → offer adaptation. Honest caveat: no variant rendered an
  offer card on the receiving phone from a consumer sender (cta_copy-only,
  offer-only and double-spec all checked), so card display may be
  commerce-gated on the sender; this fix corrects the payload handling,
  it does not promise the card renders.
- **Sticker-with-sound validates the sticker is really WebP.** A static
  PNG labelled WebP was the original sound-sticker failure: it uploads
  fine and arrives broken with no speaker badge, while the same sound on
  a proper WebP (static or animated) plays. `{ sticker, sound }` now
  checks the RIFF/WEBP magic for buffer, stream and URL inputs and throws
  a Boom 400 naming the actual format (PNG/JPEG/…) with conversion
  guidance, before anything uploads. Width/height are filled from the
  WebP header (VP8X/VP8L/VP8) when unset, and the sound carries a
  best-effort waveform like a voice note. Existing sound limits
  (Ogg Opus or MP4/M4A, 1 MB, 30 s) unchanged.
- **`updateProfileStatus` dual-writes About.** MEX
  `xwa2_update_text_status` alone landed in the text-status store while
  the legacy store phones show as About stayed untouched, so About never
  visibly changed. It now also sends the pre-rebase legacy
  `xmlns="status"` IQ after MEX success. A gating-type MEX failure
  (403 / not eligible / not authorized) falls through to legacy-only;
  other MEX failures still throw without a legacy write. New
  `fetchTextStatus(...jids)` reads the MEX text-status store over USync
  (`text_status` protocol, also exported as `USyncTextStatusProtocol` /
  `withTextStatusProtocol()`); `fetchStatus` still reads legacy About.

## 1.1.4 (2026-12-22) — group status media envelope fix

- **Media group statuses sent without `<enc mediatype>` — fixed.**
  `getEncMediaType` did not unwrap `groupStatusMessageV2` (or the legacy
  `groupStatusMessage`), so image/video/audio group status posts went out
  with no mediatype marker — the same silent-drop risk class as the 1.1.3
  chat theme fix. The wrapper is now unwrapped like view-once/ephemeral,
  so the inner media type (`image`, `video`, `ptt`, ...) is stamped on
  the `<enc>`; stanza type was already `media` via
  `normalizeMessageContent`. Regression tests in
  `src/__tests__/Socket/enc-mediatype.test.ts`.

## 1.1.3 (2026-12-22) — chat theme envelope fix

- **Chat themes/wallpapers silently dropped after the 1.1.2 rebase —
  fixed.** The 7.3.0 rebase dropped the pre-rebase fix (`8d50e680`)
  that marks `CHAT_THEME_SETTING` stanzas with
  `<enc mediatype="chat_theme">` and stanza type `media`; without the
  marker the server drops theme settings silently, so
  `setGroupColorScheme` / `setGroupWallpaper` appeared to succeed but
  changed nothing on phones. Restored in `getEncMediaType` /
  `getMessageType` (`Socket/messages-send.ts`), with a regression test
  asserting the stanza envelope
  (`src/__tests__/Socket/enc-mediatype.test.ts`).

## 1.1.2 (2026-12-22) — rebase onto upstream Baileys v7.3.0

wolfsocket's custom features replayed onto upstream **Baileys v7.3.0**
(latest tag at rebase time), replacing the 7.0.0-rc-era base.

Upstream gains now included: libsignal 7 (Rust core), baileys-core,
protococktail protocol package, `setCallStanzaHandler` (wolfcall hook),
message-secret storage, channel/status reactions, keep-alive and retry
fixes, large-group non-blocking sends, LID key caching, app-state sync
fix, socket lifecycle (`autoConnect`, `connect`/`disconnect`/`destroy`),
`useSqliteAuthState` (multi-file auth state still exported), scheduled
messages, username suite, sticker packs, group history, and the
v7.0.2 + v7.2.2 security fixes.

wolfsocket customs preserved: chat themes/wallpapers, view-once
helpers, markdown tables + article card, channel status suite +
`newsletter.status` event, channel scheduling, channel poll votes,
newsletter directory, spam reporting, payments, chat wrappers
(clear/delete/pin/archive, privacy, status distribution), sync-key
auto-resolver, pin/unpin, personal/close-friends status helpers,
native-flow button shorthands (`{ text, nativeFlow }` /
`interactiveButtons`, `prepareNativeFlowButtons`), view-once V2 /
V2-extension sending, quiz + timed polls, raw poll vote / add-option
passthrough, enhanced sticker flags, full-size profile pictures.
`sendGroupStatus()` and `sendStickerPack()` are now aliases over
upstream's group-status option and sticker-pack content; older
username method names alias upstream's username suite.

Breaking / consumer notes:
- `buttonsMessage` sending is rejected upstream (400 since v7.2.4) —
  move to `replyButtons` / interactive content.
- `useMultiFileAuthState` is deprecated upstream but still exported.
- `sendStickerPack` maps onto upstream sticker-pack options:
  `trayIcon` becomes the cover; `origin`, `caption`, per-sticker
  `fileName`/`isAnimated`/`isLottie`/`mimetype` are not carried over,
  and `publisher` is required by upstream validation.
- `findUserByUsername` now resolves via upstream `resolveUsername`
  and returns `{ jid: lid, contact: false }`.
- Native-flow shorthand types renamed `WolfNativeFlowButton` /
  `WolfNativeFlowButtonShorthand` / `WolfNativeFlowSection`
  (upstream owns the `NativeFlowButton` name now).
- Dependencies changed: `libsignal` ^7.0.1, `baileys-core` ^0.6.1,
  `protococktail` ^3.1058448691.0; `music-metadata` and
  `whatsapp-rust-bridge` dropped (upstream audio handling).

## 1.1.1 (2026-12-22) — security patch release

Backports the upstream Baileys **v7.0.2 security fixes** and the v7.2.1
refused-prekeys reliability fix. **Upgrade recommended for everyone.**

- **Curve.verify** now returns the actual signature-check result
  (GHSA-xq6x-f65q-gm4j) — Noise server-certificate verification and
  pairing account-signature checks were previously ineffective.
- **Noise handshake** verifies the full certificate chain and rejects
  undecodable certificate details.
- **libsignal ≥ 6.0.1** required (GHSA-26m9-5cgg-jg63: session key
  material in logs), plus libsignal session entries redacted in logs.
- **Retry receipts** are only answered with messages we sent
  (GHSA-mchp-4q3r-rw7m).
- **Stanza handlers** are crash-isolated — a throwing handler or
  listener no longer kills the process (GHSA-mpch-h3qj-2v56).
- **Media downloads** validate URLs/hosts, check the media MAC, and
  drop credential headers on cross-host redirects
  (GHSA-j837-5w38-8ccf).
- **Link previews** only fetch public addresses, check addresses at
  connect time, follow redirects safely, and scope credentials to
  their origin (GHSA-cwvh-p3gm-x27q).
- **Sender-key distribution** group ids are validated, closing the
  auth-file path escape (GHSA-6v5f-rv4q-qmqr).
- **Sends survive refused pre-keys** (upstream v7.2.1): one stale or
  removed companion device no longer fails the whole send.
- Verified already present, no change needed: retry-479
  double-encryption fix and per-id retry budget (upstream v7.2.1).

## Unreleased

### README: view-once and app-state patches documented (2026-12-06)

- **README** — no longer just points at Baileys. New sections document
  the view-once approach (`extractViewOnceMedia`,
  `downloadViewOnceMessage`, the Android-identity requirement and the
  cache-on-arrival pattern) and the app-state patch approach (the sync
  key, `makeSyncKeyAutoResolver`, `archiveChat`, `chatModify` mute,
  `pinMessage` / `unpinMessage`, and the generic patch). The
  "Differences from upstream Baileys" list now includes view-once,
  app-state patches and chat themes.

### QR link runner and group archive test (2026-11-28)

- **`Example/qr-link.ts`** — new QR link runner for testing. Prints the
  pairing QR to the terminal with `qrcode-terminal` and also writes it as
  `baileys_auth_info/qr.png` (plus the raw string as `qr.txt`), so it can
  be shared as an image. Session lives in `baileys_auth_info/` (gitignored)
  and is never cleared by the script; on close it reconnects unless logged
  out. Live-tested 2026-11-28: linked WhatsApp account 254785471416.
  Notes from that run: the first WhatsApp Web handshake timed out (408)
  and the second connected; QRs live 60s for the first one, then 20s each,
  so sharing a QR image is a race — a pairing code is the fallback.
- **`Example/test-group-archive.ts`** — group archive test. Resolves a
  group from an invite link/code/JID, joins via `groupAcceptInvite` if not
  already a member, sends one test message, then calls
  `sock.archiveChat(jid, true, [that message])` and waits for the
  `chats.update` event confirming `archived: true`. Leaves the group
  archived for verification on the phone. Live-tested 2026-11-28 on group
  "WolfSocket" (`120363414160399028@g.us`): archive call returned ok and
  the event confirmed `archived: true`.
- **`Example/test-group-unarchive.ts`** — group unarchive test. Connects
  with the saved session and calls `sock.archiveChat(jid, false, [])`,
  waiting for the `chats.update` event confirming `archived: false`.
  Live-tested 2026-11-28 ~15:33 EAT on the same WolfSocket group: call
  returned ok and the event confirmed `archived: false`. Group left
  unarchived.
- **`Example/test-view-once-download.ts`** — view-once media download
  test. Connects with the saved session, waits up to 10 minutes for a
  view-once in the group, then downloads it with
  `downloadViewOnceMessage(msg, 'buffer', {}, { logger, reuploadRequest:
  sock.updateMediaMessage })` and saves it under `baileys_auth_info/`.
  Live test 2026-11-28: **blocked at delivery, `downloadViewOnceMessage`
  itself never got a message to download.** Three view-onces (two from a
  second account in the group, one from the linked number itself) all
  arrived as CIPHERTEXT stubs (`messageStubType: 2`, no content) and
  neither the PDO placeholder resend nor the retry receipt brought the
  content back within ~5 minutes each. A fourth send 2026-11-28 ~16:00
  EAT, caught live by the listener in `any` mode (watch all chats), did
  the same: `fromMe` stub, no resend after 2+ minutes. The library's own
  comment in `src/Socket/messages-recv.ts` notes a PDO resend to the own
  phone does not answer for view-once. Retrying a re-delivered same-id
  message is allowed (an early version of this script wrongly marked the
  id seen on first sight of the empty stub). The script also accepts
  `any` as its argument to watch all chats. Still open: needs a view-once
  that actually arrives with content, e.g. a 1:1 DM instead of a group —
  ruled out 2026-11-28: the only 1:1 is the self-chat
  (`161031913480224@lid`), where WhatsApp disables view-once.
- **`Example/test-view-once-played.ts`** — untested variant of the
  view-once test: on a content-less stub it sends the receipts an
  opening client would (`read`, then `played` via `sock.sendReceipt`)
  and keeps waiting for the content to arrive before downloading.
  Prepared 2026-11-28, not yet run live (superseded by the Android
  test below).
- **`Example/test-view-once-android.ts`** — view-once download test
  with an Android browser identity (`browser:
  Browsers.android('Chrome')`, i.e. `["Chrome", "Android", ""]`).
  Same listener as `test-view-once-download.ts` otherwise. Live-tested
  2026-11-28 ~16:10 EAT: **PASSED** — the view-once arrived with full
  content (`imageMessage`, `isViewOnce: true`, URL + directPath +
  mediaKey) and downloaded as a valid JPEG, 45,476 bytes
  (`baileys_auth_info/view-once-AC6EAE555A0B7FCFD1B0EA65892508DF.jpg`).
  The fix came from Casper-Tech-ke/baileys (xspacesocket), whose
  CHANGELOG says view-once recovery works "once the connection uses an
  Android browser identity": its extraction helpers are identical to
  wolfsocket's, only the companion identity differs. The same auth
  state reconnects fine under either identity (the normal Mac/Chrome
  runner reconnected right after), and no session files were touched.
  Note: Baileys warns the Android browser identity is experimental.

## Mute / unmute chats (2026-11-28)

- **Mute** — `chatModify({ mute }, jid)` was already in the
  library (an app-state patch at index `['mute', jid]`,
  `regular_high`, apiVersion 2); `mute` is the absolute end
  timestamp, `null` unmutes. Live-tested: muted the WolfSocket
  group for 60 minutes and the server echoed `chats.update` with
  `muteEndTime` set, then unmuted and the echo came back
  `muteEndTime: null`. `Example/test-mute-group.ts mute [minutes]`
  / `unmute` runs it from the terminal; the command bot answers
  `.mute [minutes]` and `.unmute` in the group or DM.

## Ringtones (in progress)

- **Notification tones** — the protocol only carries *global*
  default tones, in `SyncActionValue.SettingsSyncAction`
  (`defaultNotificationToneId`, `groupDefaultNotificationToneId`,
  `notificationToneId`, `statusNotificationToneId`). wolfsocket's
  proto had none of it, so the message was added to
  `WAProto/WAProto.proto` (`SyncActionValue.settingsSyncAction =
  78`) and regenerated, and `processSyncAction` now emits
  `settings.update { setting: 'settingsSync', value }` when one
  arrives. There is NO per-chat tone field or sync action in
  wolfsocket, plogme, or Casper's protos — per-chat tones look
  phone-local (WhatsApp Web in a browser can't set them either).
  `Example/test-ringtone-watch.ts` watches for settings syncs: run
  it, then change the global Messages tone and the WolfSocket group
  tone on the phone, and see what arrives. If the global change
  arrives and the per-chat one doesn't, per-chat tones can't be set
  from any companion.
  **Outcome 2026-11-28 ~17:02 EAT: two personal-tone changes on the
  phone produced zero sync traffic to the companion** — no dirty
  notification, no mutation, live or on reconnect, with trace-level
  logging on. So the phone does not sync tone changes to companions
  at all: a companion can neither list the current tones nor set
  them, and there is no patch shape to copy. The proto + event work
  above stays in place — if a settings record ever does sync (e.g.
  after a re-link), wolfsocket will now surface it via
  `settings.update` — but list/set from the bot is not buildable on
  this evidence.

## Chat themes

- **Chat themes** — set a chat's colour scheme and/or wallpaper for
  everyone in a group or a DM, via a `CHAT_THEME_SETTING` protocol
  message (`proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING`
  carrying a `ChatThemeSetting`). wolfsocket's proto had none of these
  definitions, so they were added to `WAProto/WAProto.proto` (nested
  `ChatAnimatedWallpaper` / `ChatCustomImageWallpaper` /
  `ChatDefaultWallpaper` / `ChatSolidColorWallpaper` /
  `ChatStockImageWallpaper` / `ChatThemeSetting` messages,
  `ProtocolMessage.chatThemeSetting = 30`, `Type.CHAT_THEME_SETTING =
  34`) and regenerated with `npm run gen:protobuf`.
  - `sendMessage(jid, { chatTheme: { chatThemeId: 'Royal-Blue' } })`
    — a theme name is normalised to the colour-scheme form
    (`Royal-Blue@Tonal`); `colorSchemeId`, `solidColor` (hex/ARGB),
    `stockImage`, `animatedWallpaper`, `defaultWallpaper` and
    `clearTheme` are also supported.
  - `sock.setGroupWallpaper(jid, image)` / `sock.resetGroupWallpaper(jid)`
    / `sock.setGroupColorScheme(jid, schemeId)` and the DM equivalents
    `sock.setDirectChatWallpaper` / `sock.resetDirectChatWallpaper` /
    `sock.setDirectChatColorScheme`, plus `sock.clearChatTheme(jid)`.
    Custom wallpapers are encrypted and uploaded with the
    `chat-wallpaper-image` media type first, then referenced by
    directPath + mediaKey + hashes. Colour-scheme-only updates need
    `allowUnverifiedPartialUpdate: true` (whether the existing
    wallpaper is preserved is unverified). A `scope: 'me'` change is
    refused — it is a client-local appearance setting with no verified
    protocol operation. A resolved call only confirms the stanza was
    written to the socket, not server acceptance.
  - Live-tested 2026-11-28 ~16:25 EAT on the WolfSocket group and the
    DM with the second account: group colour scheme
    `Royal-Blue@Tonal`, group custom wallpaper (uploaded photo), DM
    colour scheme `Emerald@Tonal` — all three messages written
    (ids `3EB0300B6C4B486D42B984`, `3EB0CD9B59C90A841D697F`,
    `3EB028CF6409AD5388DFE9`). **Phone check 16:29 EAT: no changes** —
    the theme did not apply. The first send was missing the
    `mediatype: 'chat_theme'` marker on the stanza: plogme's
    `relayMessage` sets it (and stanza type `media`) for
    `CHAT_THEME_SETTING`, wolfsocket's did not, so the server dropped
    the setting silently. Fixed in `Socket/messages-send.ts`
    (`getMessageType` returns `media` for theme settings and
    `relayMessage` sets `extraAttrs['mediatype'] = 'chat_theme'`).
    Re-tested ~16:33 EAT with the fix (ids `3EB01F991609A8CD64A93F`,
    `3EB0AA9E6CAF455DDBFB32`, `3EB0DB822E8DB182078C18`) — **VERIFIED
    on the phone 2026-11-28 ~16:39–16:42 EAT**: the group wallpaper
    shows the uploaded photo, and colour schemes change the bubbles
    (Red, then Royal-Blue via the command bot). So chat themes work
    end to end: wallpaper + colour schemes, group + DM.
  - Test: `Example/test-chat-theme.ts` and
    `Example/test-chat-theme-color.ts` (colour-scheme-only check);
    unit tests: `src/__tests__/Utils/chat-theme.test.ts` (11 tests).
  - `Example/theme-command.ts` — a command bot you run against the
    saved session: type in the WolfSocket group (or the DM with the
    second account) `.theme <name>` (royal-blue, red, emerald,
    green, pink, purple, default, or a full id), `.theme list`,
    `.theme clear`, `.wallpaper` (with a photo attached or replying
    to one), `.wallpaper reset`, `.theme help`. Only the owner's
    accounts can run commands. The bot replies in the chat to
    confirm. Run with `npx tsx ./Example/theme-command.ts`; the
    `--selftest` flag sends `.theme list` once after connecting.
- **`Example/test-media-download.ts`** — normal media download test.
  Same listener pattern, downloads any image/video/audio/document in the
  group with `downloadMediaMessage(msg, 'buffer', {})`. Live-tested
  2026-11-28 ~15:52 EAT: **PASSED** — a normal photo from the linked
  number arrived fully readable (`imageMessage`, URL + directPath +
  mediaKey) and downloaded as a valid JPEG, 112,896 bytes
  (`baileys_auth_info/media-AC73ABA7F2EDC393FC629F52E34BF08E.jpg`).
  This proves group decryption and the media download path work, so the
  view-once failure above is delivery-specific, not a download bug.
- **`qrcode` (+ `@types/qrcode`)** added as devDependencies so the QR
  runner can write the PNG. `yarn.lock` was not regenerated here (no Yarn 4
  on the test machine; install ran with npm) — run `yarn install` to
  refresh it.

## 1.0.7 - 2026-11-22

### View once recovery (2026-11-21)

The bot's `.vvsave` command proved that view once media can be recovered
once the connection uses an Android browser identity — but the unwrap and
download logic lived in the bot. The fork now carries it, so any bot can
recover a view once with one call instead of reimplementing the unwrap:

- **`downloadViewOnceMessage(message, type, options, ctx?)`** unwraps a view
  once message and downloads its media. When the media arrived with a media
  key but no URL/directPath, it first asks the sender's device to re-serve
  it via `ctx.reuploadRequest` (`sock.updateMediaMessage`) — previously
  `downloadMediaMessage` threw before it could reupload when there was no
  URL at all. Throws a Boom (400) when the message is not view once media,
  or when it has no URL and no reupload was supplied.
- **`extractViewOnceMedia(content)`** is the pure unwrap + detect step: it
  peels disappearing-message and view once wrappers (V1, V2, V2Extension,
  nested, plus documentWithCaptionMessage) and returns the inner media, its
  kind (`image` / `video` / `audio` / `document` / `ptv`) and whether it is
  view once. It also counts document view once and a bare media message
  carrying the `viewOnce` flag — cases `isViewOnceMessage` (the send-path
  check, unchanged) does not cover.

Bot-side stays bot-side: the browser identity choice, where the original
message comes from (store / quoted copy), and where the recovered media is
sent.

### View-once recovery follow-ups (2026-11-22)

- An unavailable view-once (`<unavailable type="view_once"/>` with no enc
  node) now gets a CIPHERTEXT stub instead of staying null, so the
  placeholder-resend path actually runs. The socket also sends the sender
  a retry receipt (never for own messages) and waits up to 60s for the
  PDO response instead of 8s. Live-tested: the sender's phone re-delivers
  the same unavailable stub rather than the content, so recovery still
  depends on the sender's device serving it — but the request paths now
  fire instead of staying silent.

### Poll votes counted (2026-11-22)

- `sendPollVote` now marks poll-update enc nodes `decrypt-fail=hide`
  (pins and reactions already had it). Phones drop votes without it, so
  a vote could be server-acked and never counted — the 2+2 quiz vote
  that stayed 0/0. From upstream WhiskeySockets PR #2927 (still open).

### Contacts: add, edit and remove

The contact controls were in the socket from the start but never listed
here — they are the ones the bot's contact commands use:

- **`sock.addOrEditContact(jid, contact)`** saves or updates a WhatsApp
  contact for a JID. `contact` carries the name (`fullName` /
  `firstName`) and the LID/phone JIDs; the contact is saved in WhatsApp
  only, not in the phone's address book. Sent as a contact sync patch.
- **`sock.removeContact(jid)`** removes a WhatsApp contact (a contact
  sync patch with a null contact).

### Pin safety and poll vote in LID-addressed groups (2026-11-21)

- **Pin safety:** `sock.pinMessage(jid, key, duration?)` now refuses to
  pin a message that is not in the chat — the message is looked up in
  the store first, and a missing message (or one that belongs to another
  chat) is refused instead of sent. Pinning a message that does not exist
  got an account flagged, so the pin is only sent after the message is
  found.
- **Poll vote in LID-addressed groups:** `sock.sendPollVote(...)` now
  uses the bot's LID as the voter id when the poll is LID-addressed
  (creator JID, participant or addressing mode is a LID); otherwise it
  uses the phone JID as before. Receivers decrypt a vote with the voter
  id from the vote message's key, so the wrong form made the vote
  undecryptable and it never counted — the send still succeeded, which is
  how the 2026-11-21 "Alice" poll showed a vote sent but stayed 0/0.

### Poll voting (2026-11-21)

No Baileys had a simple way to vote on a poll — every fork could only send a
vote that was already encrypted. The fork can now vote by option name:

- **`sock.sendPollVote(jid, pollCreationMessageKey, options, pollInfo)`**
  encrypts the vote and sends it through the raw `pollUpdateMessage`
  passthrough. `options` is one option name or a list of them;
  `pollInfo.messageSecret` is the poll creation message's
  `messageContextInfo.messageSecret`, and `pollInfo.creatorJid` defaults
  to the author of the creation key. The fork does not look the creation
  message up in any store.
- **`encryptPollVote(vote, ctx)`** (`src/Utils/process-message.ts`) is the
  exact mirror of `decryptPollVote`: the same two-step HMAC-SHA256 key
  derivation from the creation message's secret, AES-256-GCM with a random
  12-byte IV and a 16-byte tag, over a `PollVoteMessage` of SHA-256 option
  hashes — verified by round-trip tests against `decryptPollVote`.
- The receive side is unchanged: incoming votes are still not decrypted
  live (the commented-out block stays as it is).

### Block, report by JID and onWhatsApp (2026-11-21)

The block, report and number-check surface now matches the shape other forks
expose (verified against the app's own spam report builder, `J9G`):

- **Block:** `sock.updateBlockStatus(jid, 'block' | 'unblock')` already accepted
  a phone-number JID or a LID (it resolves the other side through the LID
  mapping); `sock.fetchBlocklist()` returns the blocked JIDs.
- **Report by JID:** `sock.reportSpam(jid, options?)` reports a contact, group
  or channel in a single IQ and returns `{ jid, flow, reported, reportId,
node }` (default flow `overflow_menu_report`). `options.flow` is an alias
  of `spamFlow`, and `options.source` names the reported member inside a
  group (the `spam_list` `source` attribute). `options.messages` attaches
  messages to the report. The message-based `sock.reportSpam(messages,
options?)` is unchanged.
- **Flow names:** `SPAM_FLOWS` now covers the app's whole validated flow
  enum — 36 report flows plus the 13 bare entry-point values — and also
  exports the PascalCase aliases (`GroupInfoReport`, `OverflowMenuReport`,
  `MessageMenu`, `ContactInfo`, `ChatInfoReport`, `StatusReport`, …) with
  the identical wire values.
- **Report id parsing:** the server's reply is now read from both shapes —
  `<report id="…"/>` (the app's own parser) and `<report_id>…</report_id>`.
- **Number check:** `sock.onWhatsApp('1234567890')` checks a single number
  (or several) and returns `[{ jid, exists }]`.

### Channel status publishing & management (2026-11-21)

Channel statuses can now be published and managed from the socket:

- **Send:** `sock.newsletterSendStatus(jid, content, options?)` posts a text, image, video or audio status to a channel and returns the server id (`newsletterStatusServerId`) to use for reactions and pins. Image/video statuses can be marked as a question (`question: true`) or as AI-generated content (`aiContent: true`); a question can be answered with `interactionType: 'question_response'` plus `parentServerId`.
- **React:** `sock.newsletterReactStatus(jid, serverId, emoji | null)` reacts to a status, or removes the reaction with `null`.
- **Revoke:** `sock.newsletterRevokeStatus(jid, statusId)` deletes a published status.
- **Fetch:** `sock.newsletterFetchStatus(jid, { count, before?, after? })` lists published statuses, paginated by server id.

### Polls: quiz, timed, add-option, vote passthrough (2026-11-21)

Poll creation now covers the newer poll shapes, all verified against the
app's own proto fields (PollCreationMessage fields 9-11, PollAddOptionMessage
field 121):

- **Quiz polls:** `poll: { pollType: 1, correctAnswer }` sends a quiz poll
  (single-select only; the correct answer must be one of the values).
- **Timed polls:** `poll: { endTime, hideParticipantName, allowAddOption }`
  sets the closing time (unix seconds, must be in the future), hides voter
  names, and lets participants add their own options.
- **Add an option:** `sock.sendMessage(jid, { pollAddOption: { pollCreationMessageKey, option } })`
  adds one option to an existing poll (the option hash is derived the same way
  vote aggregation matches options). A raw `pollAddOptionMessage` passes
  through untouched.
- **Vote update:** a raw `pollUpdateMessage` (pre-encrypted vote) passes
  through untouched for callers that encrypted the vote themselves.
- **Alias:** `selectableOptionsCount` is accepted alongside the historic
  `selectableCount` (the proto name wins if both are given).


### Fresh sessions resolve on their own (2026-11-20)

- **Fixed:** chat actions that need synced state (archive, pin, clear, status audience) now work on a freshly connected session without a manual step.

### Privacy, pins and statuses fixed (2026-11-20)

Several account and chat controls that did not work are now fixed:

- **Privacy settings:** `sock.updatePrivacySettings({ call, status, last, online, profile, groupadd, readreceipts, messages })` changes any combination of the eight settings in one call; each one is sent through its own privacy query and the rest are left alone.
- **Status audience default:** `sock.updateStatusDistributionMode(mode, userJids?)` sets the default audience for new statuses — contacts, allow list, deny list, or Close Friends (mode 3).
- **Pin and unpin chats:** `sock.pinChat(jid, pin?)` pins or unpins a chat; `sock.archiveChat(jid, archive, lastMessages)` archives or unarchives it.
- **Pin and unpin messages:** `sock.pinMessage(jid, key, duration?)` pins a message in a group or 1:1 chat (default 1 day, up to 30 days) and `sock.unpinMessage(jid, key)` removes it.
- **Personal status:** `sock.sendPersonalStatus(content, options?)` posts a status to `status@broadcast`.
- **Close Friends status:** `sock.sendCloseFriendsStatus(content, closeFriendJids, options?)` posts a status visible only to the given close friends (close-friends audience marker plus the recipient list).
- **Status viewing and reactions:** `sock.markStatusViewed(key, participant?)` marks a group or personal status as viewed, and `sock.reactToStatus(jid, key, emoji, statusJidList?)` reacts to a group or personal status.

### Native interactive buttons (2026-11-16)

Baileys can now send real interactive messages with native-flow buttons —
no third-party plugin needed. The `gifted-btns` npm package (mauricegift)
was checked as the reference for the mechanism, but its main file is
heavily obfuscated with an anti-tamper check, so it is NOT installed or run;
the same capability is implemented natively here, following the proven
chaeulso/baileys reference implementation.

- **Authoring:** `sock.sendMessage(jid, { text, footer, interactiveButtons: [...] })`
  or the reference-style `nativeFlow` field (same shape). `interactiveButtons`
  is an alias for `nativeFlow`.
- **Button kinds:** `{ id }` quick-reply, `{ copy }` copy-to-clipboard
  (`cta_copy`), `{ url }` open link (`cta_url`, `useWebview` for an in-app
  webview), `{ call }` dial (`cta_call`), `{ sections }` option sheet
  (`single_select`), plus already-shaped `{ name, buttonParamsJson }` rows
  passed through untouched. `text`/`buttonText` is the display text,
  `icon` is upper-cased automatically. `offerText` (+ `offerUrl`,
  `offerCode`, `offerExpiration`) adds a limited-time-offer banner and
  `optionText` (+ `optionTitle`) a bottom sheet.
- **Media headers:** `image` / `video` / `document` / `location` /
  `product` with a `caption` become the interactive header; any other media
  (e.g. audio) is rejected with `Invalid media type for interactive message
  header` (Boom 400). `audioFooter` attaches a voice-note footer, `bizJid`
  / `shopSurface` add collection / storefront headers.
- **Wire:** `relayMessage` auto-injects the `<biz>` binary node (mixed
  native-flow v9, first-party-flow v2, `order_details` for
  `review_and_pay`, product-list for `listMessage`, quality-control
  always) whenever the message is an interactive shape, unless one is
  already present; `addBizAttributes` on the relay options forces it
  (secureMetaServiceLabel). `sendMessage` also adds the `bot` node
  (`biz_bot: '1'`) for interactive messages in 1:1 chats; groups get only
  the `biz` node.
- **API:** `prepareNativeFlowButtons`, `hasValidInteractiveHeader` and
  `shouldIncludeBizBinaryNode` (Utils), `getBizBinaryNode` (WABinary), and
  the `NativeFlowButton` / `NativeFlowButtonShorthand` /
  `NativeFlowButtonRow` / `NativeFlowSection` types.

### Upstream catch-up (WhiskeySockets/Baileys, 2026-11-16)

Caught the fork up with upstream HEAD (bb0a87e) and 20 open upstream PRs.
Nothing here changes the fork's own features; these are upstream fixes
ported by hand (the fork is wolfsocket-lineage, so no cherry-pick applies
cleanly).

- **Media downloads no longer fail on the `a.whatsapp.net` placeholder host**
  (upstream a5c3ee7 / PR #2900) — some media messages carry a `url` on
  `a.whatsapp.net`, which does not resolve, while their `directPath` is
  valid. `extractHost` now returns `undefined` for that host so the
  download falls back to `mmg.whatsapp.net`.
- **`WIN32` → `WIN_HYBRID`** in the connection validator (upstream 0af2386).
- **Poll result snapshot message field 114 → 115** (PR #2887) — WAProto
  `pollResultSnapshotMessageV3` moved; proto, encoder and Message decoder
  updated.
- **WhatsApp Web version bumped to `[2, 3000, 1054660005]`** (PR #2905) —
  hardcoded fallback only; the bot fetches the live version at connect.
- **History-sync requests now carry `privacy_sensitive: '1'`** (PR #2853,
  adapted — the fork routes peer-data operations through `sendPeerMessage`,
  so the attribute is added there) or the server drops the request
  silently. `fetchMessageHistory` also normalises `oldestMsgTimestamp`
  (ms → s).
- **Pairing-code registration hardened** (PR #2872) — the link-code
  companion-reg stanza is only processed at the `primary_hello` stage,
  registration uses a proper nonce buffer, and a successful pairing now
  sets `registered: true`.
- **Undecryptable own messages are acked, not retried** (PR #2864) — stops
  a `<stream:error><ack/>` teardown when the bot cannot decrypt its own
  message.
- **Socket close errors now include the close code/reason** (PR #2865).
- **Presence is only sent when the account name actually changed**
  (PR #2789) — stops a nameless `<presence/>` marking the account online.
- **Auth state is written atomically** (PR #2855) — temp file + rename,
  so a crash mid-write cannot corrupt `creds.json` and lose the session.
- **Community metadata accepts `<community>` or `<group>`** (PR #2808)
  with a clear error when neither is present.
- **Buffered edits no longer clobber the upsert timestamp** (PR #2896).
- **Message receipts no longer overwrite the send timestamp** (PR #2879) —
  receipts now arrive as a proper `message-receipt.update` event with
  receipt/read/played timestamps.
- **View-once sends carry `<meta view_once="true"/>`** (PR #2837) — covers
  retry resends too. This fixes *sending* view-once (`.toviewonce`); it
  does not affect receiving others' view-once (`.vv`).
- **Retry resends no longer double-encrypt** (PR #2898) — the participant
  is no longer added to the regular fan-out, and sessions are asserted
  before the dedicated retry encryption.
- **Retry requests are charged once per accepted id** (PR #2892) — new
  `acceptRetryIds` helper; not-from-me retry requests return early.
- **Sender-key map is set only from keys actually produced** (PR #2891).
- **Retry counts are restored, never lowered** (PR #2888) — new
  `restoreRetryCount`; the fallback path no longer deletes the cache key
  at the limit.
- **Retry resends use LID-aware addressing** (PR #2856) — new
  `isOwnDeviceJid` / `buildRetryResendAddressing`; our own device is
  matched by LID, not just the user part.
- **Media re-upload works for JSON-persisted messages** (PR #2835) —
  media-retry keys accept a base64 string as well as a buffer, and an
  expired link (403 with an expired `oe` signature) or a 404/410 now
  triggers a re-upload instead of failing.
- **Channel statuses are acked** (PR #2883, adapted) — a contact's status
  stanza is now acked via `sendMessageAck` when it carries no newsletter
  payload, or the server kills the stream ~50 minutes later. Newsletter
  statuses stay un-acked (the fork's deliberate design). The offline node
  processor now handles the `status` type.
- **Newsletter media uploads use the newsletter paths** (PR #2434) —
  `NEWSLETTER_MEDIA_PATH_MAP` (`/newsletter/newsletter-*`), server
  thumbnail generation (`server_thumb_gen=1`) and transcoding for
  video/gif/ptv, and the upload result returns `thumbnailDirectPath` /
  `thumbnailSha256`; newsletter messages now carry those fields and omit
  `url` (directPath only).

### Bug Fixes

- **Group history bundles now encrypt with the `group-history` media type** —
  `sendGroupHistory` encrypted the bundle file as `document` media (HKDF info
  "WhatsApp Document Keys"), but the official client uses a dedicated
  `group-history` media type whose HKDF info is literally "Group History"
  (WhatsApp APK 2.26.45.71, `C14030jh.java` MmsType table). The recipient's
  phone derives the bundle keys with "Group History", so the bot's file
  decrypted to garbage, the SHA-256 check failed and the bundle was silently
  dropped — and the phone only creates the history notice after a successful
  import, so no notice from the bot ever appeared (the server still acked the
  send, and WhatsApp Web showed the raw notice). `MEDIA_HKDF_KEY_MAPPING` /
  `MEDIA_PATH_MAP` gained a `group-history` entry, `hkdfInfoKey` returns the
  literal "Group History" for it, and `sendGroupHistory` now encrypts and
  uploads with that type. Nothing else in the bundle changed (Ft1 encoding,
  bundle/notice proto fields and metadata were already correct).

- **Group member tag / role changes (`modify`) now emit `group-participants.update`** —
  the `w:g2` `modify` notification (member tag / admin-role change, confirmed
  as a recognised action in the official app's GroupNotificationHandler —
  WhatsApp APK 2.26.45.71, `C1S4.java:31035`) was reduced to bare JID strings
  in `handleGroupNotification`, and `process-message` then `JSON.parse`d each
  param, which throws on a bare JID — so the `modify` event never fired and
  the bot's membership-tag handler never ran. `handleGroupNotification` now
  builds the same full participant objects as promote/demote/add
  (`{ id, phoneNumber, lid, username, admin }`, JSON-stringified into
  `messageStubParameters`), and the `CHANGE_NUMBER` case parses defensively
  (bare JID falls back to `{ id }` instead of throwing). Verified with a
  synthetic `processMessage` test: bare-JID and JSON-object params both emit
  `group-participants.update` with action `modify` and the participant
  attributes intact.

### Features

- **Member tag (`modify`) now carries the tag text** — `groupParticipantsUpdate`
  gained an optional 4th `tag` argument: for the `modify` action a non-empty
  tag is sent as a `tag` attribute on the `<participant>` node
  (`<modify><participant jid="..." tag="TEXT"/></modify>`), matching the
  official app's member-tag flow (WhatsApp APK 2.26.45.71: the tag is a
  free-text label, max 30 chars, stored on the participant record
  `C13710jB.A04`, read from group metadata via
  `GroupParticipantsManager.getMemberTag`, and set through the group request
  layer — `C2JZ.A00` → `C17232wK.A00`, empty text = clear). Omitting the
  tag sends the bare modify (clear). `GroupParticipant` gained a `tag`
  field, and `extractGroupMetadata` + `handleGroupNotification` now parse
  `attrs.tag`, so tags set in the official app show up in group metadata
  instead of being dropped. The official client only ever sets its OWN tag;
  setting another member's tag is unproven and left to the live test.

- **Link preview on group statuses** (`sock.sendGroupStatus()`) — a text
  group status containing a URL now gets the same link preview card
  (title / description / thumbnail) a regular message would. `sendMessage`
  already wired `getUrlInfo` into `generateWAMessage`; `sendGroupStatus`
  did not, so statuses never got a preview. The socket's link-preview
  config (`linkPreviewImageThumbnailWidth`,
  `generateHighQualityLinkPreview`, HTTP `options`, `logger`) is now
  passed through `GroupStatusDeps` and into `generateWAMessageContent`,
  exactly like `sendMessage`. No new API: `sendGroupStatus(jid, { text:
  'see https://example.com' })` just works.


- **Group history sharing** (`sock.sendGroupHistory()`) — the native
  `messageHistoryBundle` flow WhatsApp's own client uses when an admin
  adds a member (last 25–100 messages, E2EE). Reverse-engineered from
  the WhatsApp Android APK: the history is an encrypted bundle file
  (Ft1 protobuf of WebMessageInfo entries) uploaded as document media,
  then a `messageHistoryBundle` message plus a `messageHistoryNotice`
  record are sent into the group; the receivers' clients download,
  decrypt and import the bundle. A standalone notice on its own is
  dropped by the server — the bundle file is the actual history. No
  public Baileys fork, whatsmeow or other library had implemented this
  (re-verified Sep 2026); this is the first native implementation.

  ```ts
  await sock.sendGroupHistory('120363432773315685@g.us', ['109771495633133@lid'], messages)
  ```

  `messages` are full `proto.IWebMessageInfo` objects (key + content +
  timestamp). The bundle is encrypted with the document media keys and
  uploaded to `/mms/document`. Live test 2026-11-13 ~12:4x EAT (VPS,
  baba hany → tester group, 5 messages to new member
  109771495633133@lid): **bundle + notice both sent and visible in the
  group** (bundle 3EB06BAF5CC794022D0095, notice 3EB0254E19B3B9BC0E7BCD,
  directPath `/v/t62.7119-24/794138976_3019077851787904_904926531635696930`).
  Whether the new member's client imported the history is pending the
  user's check on his phone.

- **Delete and clear chat** (`sock.clearChat()`, `sock.deleteChat()`,
  `sock.deleteMessage()`, `sock.deleteMessageForMe()`)

  `deleteMessage(jid, key)` deletes a message for everyone (revoke; in
  a group an admin can delete someone else's message).
  `deleteMessageForMe(jid, key, timestamp, deleteMedia?)` deletes one
  message for yourself only. `clearChat(jid, lastMessages)` removes
  the WHOLE conversation — all its messages — for you, the chat stays
  in the list; this is not deleting one message. `clearChat` takes an
  optional third argument `{ deleteStarred: false }` to keep starred
  messages — the app's "Clear starred messages" checkbox unticked;
  by default starred messages are cleared too. `deleteChat(jid,
  lastMessages)` removes the whole chat for you. The chat functions
  are named wrappers around the existing `chatModify` app-state
  patches (same pattern as `star`). `lastMessages` is the chat's
  messages (at least the latest one) — the server clears everything
  up to the last message's timestamp, so pass the latest message to
  clear the whole conversation.

  ```ts
  await sock.deleteMessage('254143947797@s.whatsapp.net', msg.key)
  await sock.deleteMessageForMe('254143947797@s.whatsapp.net', msg.key, msg.messageTimestamp)
  await sock.clearChat('254143947797@s.whatsapp.net', [latestMessage])
  await sock.deleteChat('254143947797@s.whatsapp.net', [latestMessage])
  ```

  Live test 2026-11-10 07:53 EAT (VPS, sikimo.254 → baba hany):
  **delete for everyone works** — test message 3EB06041462A45DD1CC03B
  sent and revoked. The other three are **blocked, not by the code**
  (unit tests 5/5 pass, patches are well-formed) but by the session:
  the app-state sync key (`myAppStateKeyId` AAAAAKKa) was never
  shared to Baileys — the session was imported from CASPER-XD-ULTRA,
  so `session/` has no `app-state-sync-key` file and `appPatch`
  fails with `myAppStateKey ("AAAAAKKa") not present`. A full
  `resyncAppState` + 60s wait did not make the phone share the key;
  it is only shared when a companion links. To live-test those
  three, Baileys needs to link via pairing code so the phone shares
  the key. Research 2026-11-10 (online code + decompiled APK)
  confirmed there is **no other way** to clear a chat: every library
  uses this same app-state patch, and the app's own `ClearChatMutation`
  matches it exactly — so the blocker is the missing key, not the
  function.

- **Clear done on another device is now surfaced** (`chats.update` with empty `messages`)

  Incoming app-state patches flow through `processSyncAction`, which
  already emitted `deleteChatAction` as `chats.delete` and
  `archiveChatAction` as `chats.update`, but had no branch for
  `clearChatAction` — a clear from another device was decoded and
  silently dropped. A `clearChatAction` now emits `chats.update` with
  `[{ id, messages: [] }]` (the empty `messages` is the "cleared"
  signal), gated on non-initial sync like the delete branch. Live
  retest 2026-11-11 confirmed Baileys surfaces no discrete clear
  event from another device — only a generic app-state `server_sync`
  notice — so this branch also needs the app-state sync key to
  decrypt the patch before it can fire; unit tests 3/3 pass.

- **Ask the phone for a missing app-state sync key** (`sock.requestAppStateSyncKey(keyIds)`)

  Sends a peer `APP_STATE_SYNC_KEY_REQUEST` protocol message to our
  own JID — the same shape whatsmeow sends (`appstate.go`
  `requestAppStateKeys` via `SendPeerMessage`). Baileys already
  handles the expected answer, `APP_STATE_SYNC_KEY_SHARE`, by storing
  the key and emitting `creds.update` with `myAppStateKeyId`. The
  general peer-message sender was factored out as `sock.sendPeerMessage()`
  (the existing `sendPeerDataOperationMessage` now uses it; the TODO in
  `messages-send.ts` calling for exactly this is resolved). Key IDs are
  the base64 IDs Baileys uses, e.g. `['AAAAAKKZ', 'AAAAAKKa']` — the
  rotated current key first, then the old one. Runner script
  `request-appstate-key.js` sends the request and watches 90s for the
  key file to appear. **Unproven, not a fix yet:** nobody has published
  proof the phone answers this for a rotated key on an imported session,
  and WhatsApp throttles it to one request per key per 24h — run at most
  once a day. If no key arrives, re-linking via pairing code remains the
  documented fix. Unit test: wire shape 2/2 pass (key bytes round-trip).

  ```ts
  await sock.requestAppStateSyncKey(['AAAAAKKZ', 'AAAAAKKa'])
  ```

- **Full-image profile picture (uncropped DP)** — `generateProfilePicture`
  now takes `options: { full?: boolean; width?; height?; quality? }`,
  passed through `sock.updateProfilePicture(jid, content, options)`.
  With `{ full: true }` the image goes up **as it is — no crop, no
  padding, no background**: a JPEG within the server's limit is sent
  byte-for-byte, anything else is converted to JPEG at quality 92.
  WhatsApp rejects profile pictures whose longest side is over 640
  (`not-acceptable`), so a bigger image is scaled down to fit 640
  with the aspect ratio kept and nothing cut off. Jimp is **0.16.3**
  (downgraded from 1.6.1 at the user's direction) and is preferred
  over sharp for this; `extractImageThumb` was updated to the 0.16.3
  API as well. The default (no options) is the standard Baileys
  behaviour: 640×640 center crop, quality 50.

  ```ts
  await sock.updateProfilePicture(sock.user.id, imageBuffer, { full: true })
  ```

  Live-tested 2026-11-10 08:10 EAT: the user's own 1008×2304 photo
  (IMG-20261109-WA1104.jpg) was set as sikimo.254's DP with
  `{ full: true }` — it was scaled to 280×640 to fit the server's
  640 limit and accepted. Earlier probes showed the 1008×2304
  original and a 447×1024 version are both rejected
  (`not-acceptable`), while a 280×640 version is accepted, so 640 on
  the longest side is the server's limit. The earlier
  contain+white-padding version was rejected by the user and replaced
  by this.

- **Payment messages** (`sock.requestPayment()`, `sock.sendPayment()`, `sock.declinePaymentRequest()`, `sock.cancelPaymentRequest()`, `sock.sendPaymentInvite()`)

  Sends WhatsApp payment cards: a payment request (`requestPaymentMessage`
  with amount, currency, note and a 7-day expiry as the app uses), a
  payment against a request (`sendPaymentMessage`, referencing the
  request's key), declining or cancelling a request, and inviting someone
  to a payment service (`paymentInviteMessage`: 1 = FBPAY, 2 = NOVI,
  3 = UPI). Amounts are given in the currency's major units (500 =
  500 KES) and sent as `amount1000` (thousandths) plus a `Money` value
  in the currency's minor units (2 decimals by default, 0 for JPY/KRW,
  3 for KWD/BHD). The background is a colour/id background only in v1
  (no image upload). This only sends the request/message — moving money
  still needs a payment provider; the library does not settle it.

  ```ts
  await sock.requestPayment('254143947797@s.whatsapp.net', {
    amount: 500,
    currency: 'KES',
    note: 'lunch money'
  })
  ```

  Live-tested 2026-11-10 on the VPS: a 100 KES request ("wolfsocket
  payment test") sent from sikimo.254 to baba hany — the server
  accepted it (message id 3EB00BA765F8DB265415EC). Whether it renders
  as a proper payment request card on the phone is still to be
  confirmed by the user.

- **Send sticker packs** (`sock.sendStickerPack(jid, pack)`)

  Sends a whole sticker pack — up to 60 WebP stickers plus a tray icon —
  as one `stickerPackMessage` the receiver can add to their sticker
  collection. The pack is zipped in-memory (new dependency-free STORE
  writer in `src/Utils/zip.ts`, with CRC-32), uploaded as media type
  `sticker-pack`, and the tray icon is uploaded as
  `thumbnail-sticker-pack`, encrypted under the pack's own mediaKey (the
  proto carries no separate key for it, so the receiver derives it from
  the pack's key — `encryptedStream` now accepts a `mediaKey` option for
  this). Both media types are registered in `src/Defaults` with the
  HKDF info strings from the official app ("WhatsApp Sticker Pack Keys"
  / "WhatsApp Sticker Pack Thumbnail Keys") and the `/mms/sticker-pack`
  upload path. The wire shape follows the app's `FMessageStickerPack`
  builder: pack id, name, publisher, description, per-sticker metadata
  (file name in the ZIP, emojis, animated/lottie flags), the pack ZIP's
  hashes/direct path, and the tray icon's direct path + hashes
  (thumbnail fixed at 252x252, as the app does).

  ```ts
  await sock.sendStickerPack('254143947797@s.whatsapp.net', {
    name: 'My Pack',
    publisher: 'wolfsocket',
    description: 'a test pack',
    stickers: [
      { data: stickerWebpBuffer, emojis: ['😀'] },
      { data: animatedWebpBuffer, emojis: ['😂'], isAnimated: true }
    ],
    trayIcon: trayIconPngBuffer
  })
  ```

  Live-tested 2026-11-10 on the VPS: a 3-sticker pack ("wolfsocket
  test", tray icon) sent from sikimo.254 to baba hany — the server
  accepted it (message id 3EB047F4BEBAD498E3A91B), and the user
  confirmed it renders as a proper pack on his phone.

- **LID ↔ phone-number mapping** (`sock.getPNForLID()`, `sock.getLIDForPN()`, `sock.getPNsForLIDs()`, `sock.getLIDsForPNs()`)

  WhatsApp now addresses users by LID (a long-lived id) instead of their
  phone number, and the two are only linked by a mapping the client
  learns. The mapping store (`LIDMappingStore`) already existed, but the
  lookups were buried in `sock.signalRepository.lidMapping`, and
  `getPNForLID` returned the phone number with a `:0` device suffix
  (`254181847643:0@s.whatsapp.net`) while `getLIDForPN` returned the LID
  without one — so a plain `===` comparison against the phone number
  failed. Fixed: device 0 is now omitted on the PN side too, matching
  the LID side. The four lookups are now first-class socket functions.

  - `sock.getPNForLID(lid)` — phone number for a LID, or `null`. Learned
    only: the server does not disclose a phone number for a LID, so an
    unlearned LID stays `null` (verified live: a username that resolves
    to a LID with no shared history gives `null`).
  - `sock.getLIDForPN(pn)` — LID for a phone number, or `null`. This one
    has a server fallback: when the store misses, it asks the server via
    USync and stores the answer.
  - `sock.getPNsForLIDs(lids)` / `sock.getLIDsForPNs(pns)` — batch versions.

  Mappings are learned from messages where both appear (group messages
  carry `participant` LID + `participantAlt` phone number; 1:1 envelopes
  carry the sender's LID alongside the chat's phone number) and persist
  in the auth state (`lid-mapping` keys), so they survive restarts.

  Live-tested 2026-11-09 on the VPS from baba hany's session: after
  sikimo.254 sent a message to baba hany, `getPNForLID` on sikimo's LID
  returned the phone number in canonical form and `getLIDForPN` returned
  the LID back — the mapping works both ways. A LID with no shared
  history still returns `null`, as designed.

- **Report spam — all types** (`sock.reportSpam()`, `sock.reportContact()`, `sock.reportGroup()`, `sock.reportStatus()`, `sock.reportNewsletter()`, `sock.reportChannelStatus()`, `sock.reportEvent()`, `sock.reportAndBlock()`)

  Reporting is a single client→server IQ, never a message to the reported
  person — which is why the reported account's socket sees nothing. No
  Baileys fork implemented sending one; only whatsapp-rust did, and the
  exact shape was confirmed against the official client's own code,
  recovered from the decompiled WhatsApp app (`SpamReportRepo` →
  per-type RPCs → `SpamRPCManager` → `MessageClientSmaxWrapper`).

  ```xml
  <iq xmlns="spam" type="set" to="s.whatsapp.net">
    <spam_list spam_flow="…" wi_trace_id="…">
      <message id="…" t="…" from="…">
        <raw v="3" mediatype="…">…</raw>
      </message>
    </spam_list>
  </iq>
  ```

  Per whatsapp-rust and the decompiled app, the server answers with a
  `<report_id>`; the reported account is not notified. One IQ is sent
  per reported message (up to 5, per WhatsApp's FAQ). The `<raw>` bytes
  are the whitelisted-field content the reporting token is an HMAC over
  (via `extractReportingTokenContentForMessage`, newly exported from
  `reporting-utils.ts`), so the server can verify the reported content —
  the token itself is never sent in the IQ. Flow strings are the app's
  own (`chat`, `message_menu`, `group_info_report`, `status_post_report`,
  `newsletter_info_report`, `channel_status_report`, `event_info_report`,
  …), exposed as `sock.SPAM_FLOWS`; the reason codes (`spam` = 3,
  `scam_or_fraud` = 6, …) are documented in `sock.SPAM_REPORT_REASONS`
  but are **not** sent on the wire — the report IQ carries no reason
  field. `reportAndBlock` sends the report, then blocks via
  `updateBlockStatus`, the way the app's "Report and block" dialog does.

  #### Usage

  `messages` are the `WAMessage` objects to report — usually taken from
  `messages.upsert`, from a group/event/status you just sent, or from a
  channel fetch. Every call returns `Promise<{ reportId: string | null,
  messageId: string }[]>`, one entry per reported message.

  ```ts
  // 1:1 chat
  await sock.reportContact('254700000001@s.whatsapp.net', [message])

  // Group — the group JID (and subject, if passed) goes on the spam_list
  await sock.reportGroup('120363000000000000@g.us', [message], { groupSubject: 'My Group' })

  // Personal status post
  await sock.reportStatus('status@broadcast', [statusMessage])

  // Channel / newsletter
  await sock.reportNewsletter('120363000000000000@newsletter', [channelMessage])

  // Channel status
  await sock.reportChannelStatus('120363000000000000@newsletter', [statusMessage])

  // Event
  await sock.reportEvent('120363000000000000@g.us', [eventMessage])

  // Any flow, with an explicit flow string or trace id
  await sock.reportSpam([message], { spamFlow: 'message_menu' })
  await sock.reportSpam([message], { traceId: '...' }) // 24 chars, else generated

  // Report and block, like the app's dialog (two separate IQs)
  await sock.reportAndBlock('254700000001@s.whatsapp.net', [message])
  ```

  #### Live test

  Live-tested 2026-11-09 from the test account: a group message, a group
  event, and a personal status were all reported — the IQs went out with
  no error, but the server answered each with an empty
  `<iq type="result">` (no `<report_id>` at all, confirmed by dumping the
  raw reply), so `reportId` came back `null`. Whether that is because
  every reported message was the reporter's own, or because the stanza
  differs from the app's in some small way, is still open — it needs a
  report of someone else's message to tell. The channel phase could not
  run: fetching the test channel's messages times out with no server
  reply.

- **WhatsApp usernames** (`sock.checkUsername()`, `sock.getMyUsername()`, `sock.findUserByUsername()`, and more)

  The `@username` handles, separate from phone numbers: check availability,
  claim one, and look people up by theirs. Implemented from the public
  Baileys forks' username API (MEX queries + USync), not from the flagged
  `@jexkcode/baileys` package.

  - `sock.checkUsername(username)` — availability check via MEX
    (`xwa2_username_check`); returns `{ available, username, session_id }`,
    plus `suggestions` and `rejectionReasons` when taken.
  - `sock.checkUsernameMulti(usernames)` — check several at once
    (`xwa2_username_check_multi`).
  - `sock.setUsername(username, { source, sessionId, pin })` — claim a
    username (`xwa2_username_set`, `reserved: true`).
  - `sock.deleteUsername()` — give up the account's username
    (`xwa2_username_delete`).
  - `sock.getMyUsername()` — this account's username, or `null`
    (`xwa2_username_get`).
  - `sock.getUsernameRecommendations(source?)` — suggestions for this account
    (`xwa2_username_get_recommendations`).
  - `sock.setUsernamePin(pin | null)` — set or clear the username PIN
    (`xwa2_username_pin_set`).
  - `sock.findUserByUsername(username, pin?)` — resolve a username to a JID
    via USync (`contact` protocol with the username; returns
    `{ jid, contact }` or `null`).
  - `sock.fetchContactUsernames(...jids)` — look up usernames for JIDs via
    USync (`username` protocol).
  - `sock.setUsernameQueryIds({ ... })` — patch the MEX query IDs at runtime.
    WhatsApp rotates these server-side, so a stale ID shows up as a
    `GraphQL server error: Bad Request`; patching avoids a new release.
    The current IDs are exported as `sock.USERNAME_QUERY_IDS`.

  Live-tested 2026-11-09 on the VPS: `checkUsername('courtney')` → taken
  (suggestions `courtney132`, `courtney838`, `courtney969`),
  `checkUsername('wolfsocket_test_xyz_987')` → free,
  `getMyUsername()` → the test account's own username,
  `findUserByUsername('courtney')` → `null` (a taken username is not always
  resolvable without its PIN), `fetchContactUsernames` on baba hany →
  no username set. Only read-only calls were tested live; `setUsername`,
  `deleteUsername` and `setUsernamePin` change account state and were not
  run.

- **Channel statuses — receive and send** (`newsletter.status` event and `sock.sendChannelStatus()`)

  Channel statuses are the temporary (24h) updates a channel admin posts from
  the channel. They are **not** channel messages (`sock.sendMessage` to the
  `@newsletter` JID) and **not** personal statuses (`sock.sendMessage` to
  `status@broadcast`). They were previously invisible to this library: no
  function, no event, no proto field, and no MEX query existed for them.

  #### Wire format (captured live 2026-11-09, Techword 401🦅)

  A channel status arrives as a top-level `<status>` stanza from the channel's
  `@newsletter` JID — not as a `<message>`:

  ```xml
  <status from="120363331321673219@newsletter" type="text"
          id="3EB079CA1FB41899DF027B" t="1794223368" server_id="136">
    <plaintext><!-- proto.Message bytes --></plaintext>
  </status>
  ```

  The `<plaintext>` child holds a plain `proto.Message` (same encoding as a
  newsletter message): a text status is an `extendedTextMessage` (text,
  `backgroundArgb`, `font`), an image status an `imageMessage`, an audio
  status an `audioMessage`; `messageContextInfo` carries a `messageSecret`.
  Delivered statuses also carry `contextInfo.statusAttributions` with
  `type: 9` (`NEWSLETTER_STATUS` — that value is not in `WAProto.proto` yet,
  which only goes up to `LAYOUTS = 8`).

  Sending mirrors the delivery format: a top-level `<status>` stanza **to**
  the channel JID, same `<plaintext>` payload, id from
  `generateMessageIDV2`. The server assigns `t` and `server_id`.

  #### Receive

  - New `ChannelStatus` type (`src/Types/ChannelStatus.ts`): `id`,
    `channelJid`, `type`, `serverId`, `messageTimestamp`, `offline`, `text`,
    `backgroundArgb`, `font`, `message`.
  - New `decodeChannelStatus(node)` (`src/Socket/channelStatus.ts`) and new
    `'newsletter.status'` event (`src/Types/Events.ts`), wired up in
    `src/Socket/messages-recv.ts` via `ws.on('CB:status', ...)`. No ack is
    sent — the socket delivers live and offline stanzas without it.
  - The handler does not go through the offline processor (its `MessageType`
    is only `'message' | 'call' | 'receipt' | 'notification'`).
  - `proto.Message.decode` is used without `.toJSON()`: `toJSON()` turns the
    font enum `0` into the string `'SYSTEM'`.

  #### Send

  ```ts
  await sock.sendChannelStatus(channelJid, { text: 'Hello' }, { backgroundColor: '#ff0000', font: 2 })
  await sock.sendChannelStatus(channelJid, { image: buffer, caption: 'Photo' })
  await sock.sendChannelStatus(channelJid, { audio: buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true })
  ```

  `sendChannelStatus(jid, content, options)` (`src/Socket/channelStatus.ts`,
  wired into `src/Socket/messages-send.ts` next to `sendGroupStatus`) accepts
  the same content shapes as `sendMessage`. Options: `backgroundColor` for
  text statuses, `font` for text. Returns `{ id, channelJid, message }`.

  #### How to tell whether a post published

  The server's ack for the `<status>` stanza tells you:

  - ack **with `server_id`** (and no `error`) — the status was published.
    Proven live on Techword 401🦅, server ids 139–142, each then delivered
    back to a follower socket as a `newsletter.status` event.
  - ack **without `server_id`** (and no `error`) — the stanza was accepted
    but the status was **not** published. Seen on a brand-new channel
    created via `newsletterCreate` ("Baileys Test Channel",
    `120363412722391397@newsletter`): four posts acked clean and never
    appeared anywhere. A new channel created through the API apparently
    does not have the server-gated channel-status feature enabled.
  - ack with `error: '401'` — the sender is not an admin/owner of the
    channel (only admins can post a channel status).
  - ack with `error: '479'` — the stanza carried a client-set `t`
    attribute; `t` must be left for the server to assign.

  A `<message>` stanza to the channel JID — even with a
  `statusAttributions: [{ type: 9 }]` context — is accepted as a **regular
  channel message** (ack class `message`, with a `server_id`), not a status.
  A `<status>` stanza with the same attribution acks clean as a status.

  #### Tests

  - `src/__tests__/Socket/channel-status.test.ts`: 5 tests — decode of a
    text stanza, offline backlog marking, ignoring non-newsletter stanzas,
    ignoring stanzas with no plaintext, and a send test asserting the stanza
    shape and that it round-trips through the decoder.
  - Live-tested on Techword 401🦅 (2026-11-09): text, coloured text
    (`#ff0000`, font 2), image, and audio statuses all published
    (server ids 139–142) and received by a follower socket.

- **Channel auto-react example** (`Example/channel-auto-react.ts`)

  Follows a channel and reacts to each new post with a random emoji,
  after a random delay of 45s–3min so reactions do not land instantly.
  Uses the built-in `sock.newsletterFollow` and
  `sock.newsletterReactMessage` (the reaction is a `<message
  type="reaction">` IQ carrying the post's `server_id`). Run with the
  channel JID as an argument — never hardcode a channel into a shared
  script. Skips your own posts and posts without a `server_id`.

### Fixed

- **`getStatusCodeForMediaRetry` broke `npm run build`:** it indexed the
  retry-status map with a plain `number`, which `tsc` rejects (TS7053).
  The lookup is now typed to the map's keys; runtime behaviour is
  unchanged.

# 7.0.0-rc14 (2026-07-29)
