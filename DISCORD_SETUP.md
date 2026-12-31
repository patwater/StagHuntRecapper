# Set up the Discord bot

## Create the application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and select **New Application**.
2. Copy the **Application ID** into `.env` as `DISCORD_CLIENT_ID`.
3. Open **Bot**, select **Reset Token** and copy the token into `.env` as `DISCORD_TOKEN`. Anyone with this token controls the bot, so reset it if it leaks.
4. Leave every option under **Privileged Gateway Intents** off. The bot cannot read messages in your server and does not need to.

## Invite it

Replace `YOUR_CLIENT_ID` in this address, open it and choose your server:

```
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=1117184&scope=bot%20applications.commands
```

| Permission | Why the bot needs it |
|---|---|
| View Channels | To see the voice channel |
| Send Messages | To post the consent message in the voice channel's chat |
| Read Message History | To update that message when the salon ends |
| Connect | To join the voice channel |

The bot joins muted and never speaks.

## Register the commands and start

```bash
npm run register
npm run build
npm start
```

The log should show `discord.ready`, then `startup.checks deepgram=ok anthropic=ok`.

## Fix common problems

| What you see | What to do |
|---|---|
| "I could not send you a DM" | In the server's menu, open **Privacy Settings** and allow direct messages. |
| `session.start_failed code=50001` or `50013` | The bot lacks a permission in that channel. Check the channel's own overrides. |
| `session.start_failed code=ABORT_ERR` | The bot could not join voice within 30 seconds. Check **Connect** and the host's outbound UDP. |
| `startup.checks deepgram=401` or `anthropic=401` | The key is wrong or revoked. |
| `startup.checks anthropic=404` | Your organization cannot use the model named in `ANTHROPIC_MODEL`. |
| "No words were transcribed" | Nobody clicked **I consent**, or the Deepgram account has a billing problem. |
