# Coach on the web

Coach is a live interview and meeting copilot: it hears the other side of a call, transcribes it, and floats short cues and fuller answers over the call. This is its browser version: static files, with no server of ours.

Open it at <https://sourcekek.github.io/coach-web/>. Before a call, open <https://sourcekek.github.io/coach-web/check.html> on the computer and in the browser you will use: it shows what that browser allows (sharing a tab or the screen with its audio, the microphone, the always-on-top window) and tests your keys.

- **Other side:** a shared browser tab (web Teams, Zoom, Meet), or the whole screen with system audio (the Teams desktop app on Windows).
- **You:** the microphone, so Coach knows when you answer.
- **Transcription:** Deepgram streaming (Nova-3), with your own Deepgram key. An optional private mode uses Chrome's on-device recognizer for the other side only.
- **Answers:** your own Anthropic API key: `claude-sonnet-5-5` for the cue, `claude-opus-5-5` for the full answer.
- **Display:** an always-on-top Picture-in-Picture window (Chrome and Edge 116+), or a normal window elsewhere.
- **In a room:** on a phone, Coach listens to the room and tells the voices apart.

## Ground rules

- **No server of ours.** The page talks to two hosts only, `api.anthropic.com` and `api.deepgram.com`, straight from your browser. A Content-Security-Policy on every page enforces it, and Trusted Types block HTML injection. Nothing to install and no build step: the files here are what runs.
- **Your keys, your costs.** Each key goes only to its own service, which bills you directly. The page shows an estimate of what a call has cost so far.
- **Nothing kept.** Keys and prep stay in the tab's memory. No audio is recorded, no transcript is saved, no cookies, no analytics. "Remember on this device" is off by default; turned on, it keeps the keys, prep and settings in this browser, encrypted with a passphrase you choose.
- **With IT, not around it.** The browser shows its sharing indicator, and the traffic to both providers is visible to company network tools. Use it on a managed computer only with IT's or your manager's OK. Nothing here hides from, or routes around, monitoring or filters.
- **Consent.** Tell the people on the call, or use it where that is settled.

This repository holds only the published site; each commit is one publish.
