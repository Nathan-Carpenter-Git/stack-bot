import { setTimeout as sleep } from 'node:timers/promises';
import { Client, DiscordjsError, DiscordjsErrorCodes, Events, GatewayIntentBits } from 'discord.js';
import { StackBoard } from './board.ts';
import { handleInteraction, stackCommand } from './interactions.ts';
import { createMessenger } from './messenger.ts';
import { StackStore } from './store.ts';

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error('DISCORD_TOKEN is not set. Copy .env.example to .env and paste in your bot token.');
  process.exit(1);
}

// GuildMessages only tells us that someone posted. Message text stays hidden from the bot.
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });
const store = new StackStore(process.env.DATABASE_PATH || 'data/stacks.db');
const board = new StackBoard(store, createMessenger(client));

client.once(Events.ClientReady, (ready) => {
  console.log(`Logged in as ${ready.user.tag}`);
  ready.application.commands.set([stackCommand]).catch((error: unknown) => {
    console.error('Could not register /stack:', error);
  });
  void board.resume(new Set(ready.guilds.cache.keys()));
});

client.on(Events.MessageCreate, (message) => {
  if (message.author.id !== client.user?.id) board.noteActivity(message.channelId);
});

function forgetChannel({ id }: { id: string }): void {
  board.channelDeleted(id).catch((error: unknown) => console.error(`Could not clean up channel ${id}:`, error));
}
client.on(Events.ChannelDelete, forgetChannel);

// Fires only when the bot is removed or the server is deleted. A server outage is GuildUnavailable instead.
client.on(Events.GuildDelete, ({ id }) => {
  console.log(`Removed from server ${id}`);
  board.guildRemoved(id).catch((error: unknown) => console.error(`Could not clean up server ${id}:`, error));
});
client.on(Events.ThreadDelete, forgetChannel);

let stopping = false;
const activeInteractions = new Set<Promise<void>>();
client.on(Events.InteractionCreate, (interaction) => {
  // Discord tells the user that it failed, which is better than saving a press we cannot show.
  if (stopping) return;
  const handled = handleInteraction(interaction, store, board)
    .catch((error: unknown) => console.error('Interaction failed:', error))
    .finally(() => activeInteractions.delete(handled));
  activeInteractions.add(handled);
});

client.on(Events.Error, (error) => console.error('Discord client error:', error));

async function shutDown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await Promise.all(activeInteractions);
  await board.stop();
  await client.destroy();
  store.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutDown());
process.on('SIGTERM', () => void shutDown());

/** The network may not be up yet when the machine boots, so keep trying unless the token itself is wrong. */
async function logIn(token: string): Promise<void> {
  for (let delayMs = 5_000; ; delayMs = Math.min(delayMs * 2, 60_000)) {
    try {
      await client.login(token);
      return;
    } catch (error) {
      if (error instanceof DiscordjsError && error.code === DiscordjsErrorCodes.TokenInvalid) {
        console.error('Discord rejected the bot token. Reset it in the Developer Portal and update DISCORD_TOKEN.');
        process.exit(1);
      }
      console.error(`Could not reach Discord, trying again in ${delayMs / 1_000} seconds:`, error);
      await sleep(delayMs);
    }
  }
}

await logIn(token);
