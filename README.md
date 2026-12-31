# Stag Hunt Recorder

Stag Hunt Recorder is a Discord bot that listens to a salon held under the Chatham House Rule and drafts one anonymous essay from it. It hears only people who consent. The bot never writes audio or transcript text to disk, a log, a channel, cloud storage or email.

It is a refactor of [OpenRecapper](https://github.com/The-Yak-Collective/openrecapper) by The Yak Collective, used under the MIT license.

## How a salon works

1. The facilitator runs `/record channel:`. The bot sends them a test DM, joins the voice channel and posts a consent message in that channel's chat.
2. Each person who wants to be heard clicks **I consent**. That includes the facilitator and anyone who joins late. The bot never subscribes to anyone else's audio.
3. Consented audio goes straight to Deepgram, and the resulting text stays in the bot's memory.
4. The facilitator runs `/stop`. The bot leaves, collects the last results, labels the speakers A, B, C in random order and forgets who was who. The same thing happens if everyone leaves or nobody speaks for 20 minutes.
5. Anthropic drafts the essay, and a second call checks the draft against the transcript for identifying details and copied lines. The draft arrives in the facilitator's DM.
6. The facilitator reviews it. Everything is erased after 60 minutes without action.

| Command | Who can use it | What it does |
|---|---|---|
| `/record channel:` | Manage Server, or the allowed list | Starts a salon |
| `/stop` | The facilitator, or Manage Server | Ends it and drafts the essay |
| `/status` | Anyone in the server | Shows whether a salon is being heard |
| `/revise notes:` | The facilitator | Rewrites from the transcript and restarts the 60 minutes. Without notes, it retries a failed draft. |
| `/approve` | The facilitator | Erases the transcript and leaves the essay in the DM |
| `/discard` | The facilitator | Erases the transcript and deletes the draft from the DM |

**Withdraw** stops a person's audio at once and erases what they have already said. It works only until `/stop`, because after that the bot no longer knows who said what.

A failed or refused draft, or a session too long for one request, produces an error in the DM. The transcript stays in memory for another try until the timer runs out, and the bot never shortens it to make it fit. A restart or crash loses the session on purpose.

## Who else holds the data

The bot saves nothing, but three companies handle the words. These terms were checked on December 31, 2026, so check them again before a sensitive salon.

- **Deepgram** receives audio from people who consent. Every request sends `mip_opt_out=true`, so Deepgram keeps the audio and text only as long as it needs to process them. It keeps usage records, which contain no audio or text. See [Your Data](https://developers.deepgram.com/trust-security/your-data).
- **Anthropic** receives the transcript, drafts and revision notes. It deletes API inputs and outputs within 30 days by default. It can keep content flagged for a policy violation for up to 2 years. The default model requires that 30-day retention. An organization with zero data retention can set `ANTHROPIC_MODEL=claude-opus-5-5`. See [data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention).
- **Discord** carries the call, which is end-to-end encrypted, although this bot is one of the endpoints. It also stores the consent message, the draft in the DM and any `/revise` notes. DMs are not end-to-end encrypted. An approved essay stays until you delete it, and deleted messages can remain in backups for 30 to 45 days. See the [privacy policy](https://discord.com/privacy).

Do not put names in `/revise` notes, because Discord and Anthropic both receive them.

## Set it up

You need Node.js 22 or later, a [Discord application](DISCORD_SETUP.md), a Deepgram key and an Anthropic key. The native audio modules may need a C++ compiler and Python 3.

```bash
npm ci
cp .env.example .env     # then fill it in
npm run build
npm run register         # registers the slash commands
npm start
```

[`.env.example`](.env.example) describes every setting. The essay rules are in [`prompts/stag-hunt.md`](prompts/stag-hunt.md). To add a private style guide, put it in the ignored `private/` folder and set `PRIVATE_STYLE_GUIDE` to its path.

## Keep memory off the disk

The operating system can write a program's memory to disk through swap, hibernation or a core dump. Turn all three off on the machine that runs the bot.

**On a Linux host with systemd**, turn off swap and hibernation:

```bash
sudo swapoff -a
# Also remove or comment out every swap line in /etc/fstab, or swap returns at reboot.
sudo systemctl mask swap.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target
swapon --show            # should print nothing
```

Then run the bot from a unit that forbids swap, core dumps and disk writes:

```ini
[Unit]
Description=Stag Hunt Recorder
After=network-online.target
Wants=network-online.target

[Service]
User=staghunt
WorkingDirectory=/opt/stag-hunt-recorder
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
LimitCORE=0
MemorySwapMax=0
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Some systems pipe core dumps to a handler that ignores `LimitCORE`. Set `Storage=none` and `ProcessSizeMax=0` under `[Coredump]` in `/etc/systemd/coredump.conf`, and disable `apport` on Ubuntu.

**With Docker**, the host still needs swap and hibernation off. Set equal memory and swap limits, which gives the container no swap:

```bash
docker build -t stag-hunt-recorder .
docker run -d --env-file .env --read-only --ulimit core=0 \
  --memory 1g --memory-swap 1g stag-hunt-recorder
```

Do not start Node with `--heapsnapshot-signal`, `--heapsnapshot-near-heap-limit`, `--report-on-fatalerror` or `--inspect`, because each can expose memory. On a virtual machine, snapshots and live migration that include memory can also copy it, and only your hosting provider can tell you whether those happen.

## Limits

- Discord allows a bot one voice connection per server, so each server can hold one salon at a time. Each facilitator can have one open session.
- Stage channels are not supported, because Discord does not encrypt them end to end.
- Clearing memory means the bot drops every reference to the text. Node.js reuses that memory later and offers no way to overwrite it at once.
- The redaction is done by a language model. The facilitator's own reading is the real safeguard.

## Develop

```bash
npm run build
npm run typecheck
npm test
```

The tests run real Opus audio through the bot against local stand-ins for Deepgram and Anthropic, so they need no keys. Log only through `src/log.ts`, which accepts event names, numbers and short codes.

## License

This project is available under the [MIT license](LICENSE), copyright The Yak Collective for the original work.
