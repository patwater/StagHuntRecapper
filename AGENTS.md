# Guidance for coding agents

This bot handles confidential speech. Read `README.md` first.

## Rules that must hold

- Never write audio, transcript text, essay text, prompts or names to disk, a log or a channel. Essay text goes only to the facilitator's DM.
- Log only through `log()` in `src/log.ts`. Never log an error object or its message. Use `errorCode()`, because discord.js errors carry the message that failed to send.
- Subscribe to a user only in `VoiceWorker.subscribe()`, behind the consent check.
- Build Deepgram URLs only with `buildDeepgramUrl()`, which always sets `mip_opt_out=true`.
- Never shorten a transcript to make it fit. Fail and keep it in memory.
- Every way a session ends goes through `SessionManager.wipe()`. Do not add a recovery file.
- Do not commit a private style guide. This repository is public.

## Before you commit

Run `npm run build`, `npm run typecheck` and `npm test`. Branch from `main`. Do not deploy unless asked.
