## What changed and why

<!-- e.g. "Messenger renamed X to Y; page.js now tries Y, then X." Link the issue if there is one. -->

## How it was tested

- [ ] `npm test` and `npm run check` pass (CI runs them too)
- [ ] Dry run on a real chat: "Back to" reaches the expected date
- [ ] Real run with "Max per run" at about 5, confirmed unsent on another device
- [ ] Not tested on real Messenger (say why)

## Safety rules (see [AGENTS.md](https://github.com/kacper-kuliberda/messenger-history-cleaner/blob/main/AGENTS.md))

This PR keeps all of these intact:

- [ ] Only the user's own messages are unsent (exact `senderId` match, no fallback)
- [ ] Protected chats are refused by both the panel and the engine
- [ ] Nothing is selected by default; no shortcut bypasses the chat list
- [ ] Dry run stays on by default; a real run still asks for confirmation
- [ ] Removals stay sequential, with a delay and back-off
- [ ] No new network calls, telemetry or content in diagnostics
- [ ] No new permissions or host permissions

<!-- If a box can't be ticked, explain why here. Don't paste message text, names or chat screenshots. -->
