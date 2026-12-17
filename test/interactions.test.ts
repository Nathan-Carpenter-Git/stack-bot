import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { PermissionFlagsBits, PermissionsBitField, type Interaction } from 'discord.js';
import { MAX_ACTIVE_STACKS_PER_SERVER, StackBoard, type Messenger } from '../src/board.ts';
import { handleInteraction } from '../src/interactions.ts';
import { customId } from '../src/panel.ts';
import { StackStore } from '../src/store.ts';

const CAN_POST = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
let store: StackStore;
let board: StackBoard;
let rolesCreated: number;

beforeEach(async (t) => {
  if ('mock' in t) t.mock.method(console, 'log', () => {});
  rolesCreated = 0;
  const messenger: Messenger = {
    send: () => Promise.resolve('m2'),
    edit: () => Promise.resolve(true),
    delete: () => Promise.resolve(),
    lastMessageId: () => Promise.resolve(null),
    createRole: () => Promise.resolve(`role${++rolesCreated}`),
    giveRole: () => Promise.resolve(true),
    takeRole: () => Promise.resolve(true),
    deleteRole: () => Promise.resolve(),
    guildOf: () => Promise.resolve('g'),
  };
  store = new StackStore(':memory:');
  board = new StackBoard(store, messenger);
  await board.create({ id: 's1', channelId: 'c', guildId: 'g', hostId: 'host', game: 'Dota', size: 2, time: null }, () =>
    Promise.resolve('m1'),
  );
  await board.end('s1', 'owner');
});

/** Presses Restart stack and resolves to the private messages the user saw. */
async function pressRestart(userId: string, permissions: bigint[]): Promise<string[]> {
  const told: string[] = [];
  const tell = ({ content }: { content: string }) => Promise.resolve(void told.push(content));
  const interaction = {
    id: 's2',
    customId: customId('restart', 's1'),
    user: { id: userId },
    guild: { ownerId: 'owner' },
    channel: { isThread: () => false },
    appPermissions: new PermissionsBitField(permissions),
    isChatInputCommand: () => false,
    isButton: () => true,
    deferUpdate: () => Promise.resolve(),
    reply: tell,
    followUp: tell,
  };
  await handleInteraction(interaction as unknown as Interaction, store, board);
  return told;
}

for (const user of ['host', 'owner']) {
  test(`the ${user} can restart a stack, which creates a role`, async () => {
    assert.deepEqual(await pressRestart(user, [...CAN_POST, PermissionFlagsBits.ManageRoles]), []);
    assert.equal(store.get('s2')?.roleId, 'role1');
    assert.match((await pressRestart(user, CAN_POST))[0] ?? '', /already been restarted/);
  });
}

test('nobody else can restart a stack', async () => {
  assert.match((await pressRestart('amy', CAN_POST))[0] ?? '', /Only <@host> or the server owner/);
  assert.ok(store.getEnded('s1'));
});

test('a stack restarts without a role if the bot may not create one', async () => {
  assert.match((await pressRestart('host', CAN_POST))[0] ?? '', /Manage Roles/);
  assert.equal(store.get('s2')?.roleId, null);
});

test('a stack stays ended if the bot cannot post in the channel', async () => {
  assert.match((await pressRestart('host', []))[0] ?? '', /Send Messages/);
  assert.ok(store.getEnded('s1'));
});

test('anyone can end a stack', async () => {
  await board.create({ id: 's3', channelId: 'c', guildId: 'g', hostId: 'host', game: 'Dota', size: 2, time: null }, () =>
    Promise.resolve('m3'),
  );
  const told: string[] = [];
  const interaction = {
    id: 'i1',
    customId: customId('end', 's3'),
    user: { id: 'amy' },
    guild: { ownerId: 'owner' },
    isChatInputCommand: () => false,
    isButton: () => true,
    deferUpdate: () => Promise.resolve(),
    reply: ({ content }: { content: string }) => Promise.resolve(void told.push(content)),
  };
  await handleInteraction(interaction as unknown as Interaction, store, board);
  assert.deepEqual(told, []);
  assert.equal(store.get('s3'), undefined);
  assert.ok(store.getEnded('s3'));
});

test('anyone can create the role for a stack', async () => {
  await board.create({ id: 's3', channelId: 'c', guildId: 'g', hostId: 'host', game: 'Dota', size: 2, time: null }, () =>
    Promise.resolve('m3'),
  );
  const told: string[] = [];
  const tell = ({ content }: { content: string }) => Promise.resolve(void told.push(content));
  const interaction = {
    id: 'i1',
    customId: customId('role', 's3'),
    user: { id: 'amy' },
    guild: { ownerId: 'owner' },
    appPermissions: new PermissionsBitField([PermissionFlagsBits.ManageRoles]),
    isChatInputCommand: () => false,
    isButton: () => true,
    deferUpdate: () => Promise.resolve(),
    reply: tell,
    followUp: tell,
  };
  await handleInteraction(interaction as unknown as Interaction, store, board);
  assert.deepEqual(told, []);
  assert.equal(store.get('s3')?.roleId, 'role1');
});

/** Fills the server with active stacks, so no more may start. */
async function fillServer(): Promise<void> {
  for (let i = 0; i < MAX_ACTIVE_STACKS_PER_SERVER; i++) {
    await board.create({ id: `full${i}`, channelId: 'c', guildId: 'g', hostId: 'host', game: 'Dota', size: 2, time: null }, () =>
      Promise.resolve(`m${i}`),
    );
  }
}

/** Runs /stack and resolves to the private messages the user saw. */
async function runStack(id: string): Promise<string[]> {
  const told: string[] = [];
  const interaction = {
    id,
    commandName: 'stack',
    channelId: 'c',
    guildId: 'g',
    user: { id: 'host' },
    channel: { isThread: () => false },
    appPermissions: new PermissionsBitField(CAN_POST),
    options: {
      getString: (name: string) => (name === 'game' ? 'Dota' : null),
      getInteger: () => 5,
    },
    isChatInputCommand: () => true,
    inGuild: () => true,
    reply: (options: { content?: string; flags?: unknown; withResponse?: boolean }) => {
      if (options.withResponse) return Promise.resolve({ resource: { message: { id: `panel-${id}` } } });
      told.push(options.content ?? '');
      return Promise.resolve();
    },
  };
  await handleInteraction(interaction as unknown as Interaction, store, board);
  return told;
}

test('/stack starts a stack in the server', async () => {
  assert.deepEqual(await runStack('new'), []);
  assert.equal(store.get('new')?.guildId, 'g');
});

test('/stack is refused privately once the server has the most active stacks', async () => {
  await fillServer();
  assert.match((await runStack('new'))[0] ?? '', /already has 10 active stacks/);
  assert.equal(store.get('new'), undefined);
});

test('a stack cannot be restarted while its server is full', async () => {
  await fillServer();
  assert.match((await pressRestart('host', CAN_POST))[0] ?? '', /already has 10 active stacks/);
  assert.ok(store.getEnded('s1'));
});
