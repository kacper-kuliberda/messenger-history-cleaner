# Messenger History Cleaner

[![test](https://github.com/kacper-kuliberda/messenger-history-cleaner/actions/workflows/test.yml/badge.svg)](https://github.com/kacper-kuliberda/messenger-history-cleaner/actions/workflows/test.yml)

> [!WARNING]
> **This is vibecoded.** It was written with an AI coding agent over one afternoon,
> tested against a fake Messenger and then on one real account.
>
> **It can stop working at any moment.** It calls Messenger's *internal* web-client
> code, not a public API. Meta renames and reshuffles those internals whenever it
> ships an update, without notice. When that happens, the fix is usually small: see
> [Fixing it when Messenger changes](#fixing-it-when-messenger-changes).
>
> Unsending is permanent. Start with a dry run and a small limit. Use at your own risk.

A Chrome extension that unsends **your own** Facebook Messenger messages for
everyone, chat by chat, walking each chosen chat back to its very first message.
Chats you mark **Keep** (family, friends, anything you care about) are never touched.

Facebook keeps your whole message history until you remove it, and "Delete chat"
only removes your copy: the other person still has everything. This removes your
side of the conversation from their copy too.

## What it does

- **Pick chats from a list.** Nothing is cleaned unless you tick it.
- **Keep (protect) chats.** Protected chats can't be ticked, the engine refuses them
  as a second check, and the list is remembered between visits.
- **Full history.** Reads a batch, unsends your messages in it, asks Messenger for
  the next older batch, and repeats until the first message or your "Stop at" date.
- **Encrypted chats included.** An encrypted one-to-one chat is paired with its
  older unencrypted history, which usually holds the pre-2024 messages.
- **Date window.** "Older than 1 year", a custom date, and an optional stop date.
- **Dry run** (on by default) counts what would be removed and how far back it reached.
- **Gentle.** One message at a time with a delay, backs off when Facebook pushes back,
  pauses itself after 5 failures in a row, and has a per-run limit.
- **Local.** No server, no telemetry, no network requests of its own. Permissions are
  limited to `messenger.com` and `facebook.com/messages`.

It only unsends messages **you** sent. Other people's messages are never touched.
Each unsent message leaves "You unsent a message" in the chat.

## Install

The extension isn't in any extension store. You load it yourself from this repo, as an
unpacked (unsigned) extension. First, download or clone the repo
(**Code → Download ZIP**, then unzip it).

The same `extension` folder works in both Chromium browsers and Firefox.

### Chrome, Edge, Brave and other Chromium browsers (version 121+)

1. Open the extensions page: `chrome://extensions` (Edge: `edge://extensions`,
   Brave: `brave://extensions`).
2. Turn on **Developer mode** (a toggle on the page; in Edge it's in the left sidebar).
3. Click **Load unpacked** and select the `extension` folder (the one containing
   `manifest.json`).

It stays installed across restarts. To update, replace the files and click the reload
icon ↻ on the extension's card. Chrome may show a banner about developer-mode
extensions on startup; that's expected for unpacked extensions.

Docs: [Chrome: load an unpacked extension](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked) ·
[Edge: sideload an extension](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading)

### Firefox (version 140+)

Regular Firefox only keeps **signed** extensions installed, and this one isn't signed.
You have two options:

**A. Temporary add-on (any Firefox, quickest).** It's removed when Firefox restarts,
so redo it each session.

1. Open `about:debugging`, then click **This Firefox**.
2. Click **Load Temporary Add-on…** and select `manifest.json` inside the `extension`
   folder (any file in that folder works).

**B. Permanent install (Firefox Developer Edition or Nightly only).** These editions
can turn off the signature requirement; regular Firefox can't.

1. In `about:config`, set `xpinstall.signatures.required` to `false`.
2. Package the folder as an `.xpi` (a zip of the folder's *contents*):

   ```powershell
   Compress-Archive -Path extension\* -DestinationPath messenger-history-cleaner.zip -Force
   Rename-Item messenger-history-cleaner.zip messenger-history-cleaner.xpi
   ```

   ```sh
   (cd extension && zip -r ../messenger-history-cleaner.xpi .)
   ```

3. Open `about:addons`, click the gear icon ⚙ → **Install Add-on From File…**, and
   pick the `.xpi`.

**Site access:** if the panel never says "connected", open `about:addons` → Messenger
History Cleaner → **Permissions** and allow access to messenger.com and facebook.com.

Docs: [Temporary installation in Firefox](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/) ·
[Add-on signing in Firefox](https://support.mozilla.org/kb/add-on-signing-in-firefox) ·
[Manage extension permissions](https://support.mozilla.org/kb/manage-optional-permissions-extensions) ·
[Signing and distribution](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)
(self-distributed "unlisted" signing is free, if you want a permanent install on regular Firefox)

### Open the panel

Open (or reload) https://www.messenger.com. A round blue **MHC** button appears in the
**bottom-right corner of the page**: click it to open the panel (clicking the
extension's toolbar icon also works). Wait for the status to say **connected**.

## Use

1. **Load chat list**, or **Load all conversations** to pull in the whole inbox.
2. Click **Keep** on every chat you want to protect.
3. Tick the chats to clean.
4. Choose **older than** (e.g. 1 year), leave **Dry run** on, and press Start.
   - **Yours** is how many of your messages it found.
   - **Back to** is the oldest date it reached. If it stops at a recent date,
     loading older history failed for that chat (see below).
5. Untick **Dry run**, set **Max per run** to about 10, run it, and check on your phone
   that those messages show as unsent. Then raise the limit.

### Tuning the delay

**Delay between removals** defaults to 1500 ms. That is deliberately slow: about
30 messages a minute once the random extra wait is added, so 10,000 messages take
roughly 5–6 hours.

Going lower is tempting, but too small a delay makes requests start timing out
and failing. After 5 failures in a row the run pauses itself. Where that limit
sits depends on your connection, your account and Facebook's mood that day, so
**tune it yourself**:

1. Start at the default and run a batch of 50–100.
2. If the log shows no failures, lower it a little (e.g. 1500 → 1200 → 1000) and
   run another batch.
3. As soon as timeouts or failures show up, go back up a step or two and stay there.

The minimum is 300 ms; a random extra of up to 50% is added to each wait.

Spread big clean-ups over several days. Thousands of unsends in a row can earn a
temporary block from Facebook.

## Fixing it when Messenger changes

Symptoms and where to look:

| Symptom | Likely cause |
|---|---|
| Panel stays "not connected" | `page.js` didn't load: reload the tab, check the console |
| Chat list is empty or errors | thread/participant/contact tables or `loadMoreLSThreads` changed |
| "Back to" stays recent | history loader changed (`LSIssueMessagesRangeQueryStoredProcedure` or `mpsLoadMessages`) |
| Found messages but every removal fails | unsend procedure changed (`LSOptimisticUnsendMessageStoredProcedure` or `sendRevokeMsg`) |
| Finds 0 of your messages | message field names changed (`senderId`, `timestampMs`, `messageId`) |

1. In the panel, open **Diagnose → Report**. It lists which internal modules are
   present and the field names of a message row (names and types only, never content).
2. Paste [`tools/probe.js`](tools/probe.js) into the DevTools console on messenger.com
   to search the client's modules for new names.
3. All internal names live in one place: the `MOD` table at the top of
   [`extension/page.js`](extension/page.js).

Using an AI coding agent? Point it at [`AGENTS.md`](AGENTS.md): it explains the
architecture, the safety rules that must not change, and the repair workflow.

## Development

```sh
npm test       # engine tests against a fake Messenger client (Node 18+)
npm run check  # syntax check
npx web-ext lint --source-dir extension --self-hosted   # Firefox linter (CI runs it too)
```

The manifest serves both browsers: Chrome uses `background.service_worker`, Firefox uses
`background.scripts` ([MDN: cross-browser background scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)).
Firefox also needs `browser_specific_settings.gecko` (extension id, minimum version,
and the [data collection declaration](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/), which is `none`).

## Credits

The Messenger internals (module names and how to call them) come from the research
in [messenger-unsend](https://github.com/jakariatanjim-svg/messenger-unsend) (MIT).
The history walk, protected chats, chat pairing, panel and tests are new.

Not affiliated with Meta. Licensed under MIT, see [LICENSE](LICENSE); third-party
attribution is in [NOTICE](NOTICE).
