import { REST, Routes } from 'discord.js';
import { commands } from './commands';
import { Config, validateConfig } from './config';
import { errorCode, log } from './log';

validateConfig(['DISCORD_TOKEN', 'DISCORD_CLIENT_ID']);

new REST({ version: '10' })
  .setToken(Config.DISCORD_TOKEN)
  .put(Routes.applicationCommands(Config.DISCORD_CLIENT_ID), { body: commands.map((c) => c.data.toJSON()) })
  .then(() => log('commands.registered', { count: commands.length }))
  .catch((err) => {
    log('commands.failed', { code: errorCode(err) });
    process.exitCode = 1;
  });
