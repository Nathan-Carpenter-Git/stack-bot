import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ChannelGoneError, MAX_ACTIVE_STACKS_PER_SERVER, StackBoard, StackLimitError, type Messenger } from '../src/board.ts';
import type { Panel } from '../src/panel.ts';
import { StackStore } from '../src/store.ts';

class FakeChannel implements Messenger {
  messages: { id: string; panel: Panel | null }[] = [];
  edits = 0;
  sends = 0;
  gone = false;
  roles = new Map<string, { name: string; members: Set<string> }>();
  failRoleDeletes = false;
  failNextEdit = false;
  #nextId = 1;

  chat(): void {
    this.messages.push({ id: String(this.#nextId++), panel: null });
  }
  async post(panel: Panel): Promise<string> {
    await sleep(2);
    if (this.gone) throw new ChannelGoneError();
    const id = String(this.#nextId++);
    this.messages.push({ id, panel });
    return id;
  }
  send(_channelId: string, panel: Panel): Promise<string> {
    this.sends++;
    return this.post(panel);
  }
  async edit(_channelId: string, messageId: string, panel: Panel): Promise<boolean> {
    await sleep(2);
    this.edits++;
    if (this.failNextEdit) {
      this.failNextEdit = false;
      throw new Error('Discord is down');
    }
    const message = this.messages.find((m) => m.id === messageId);
    if (message) message.panel = panel;
    return message !== undefined;
  }
  async delete(_channelId: string, messageId: string): Promise<void> {
    await sleep(2);
    this.messages = this.messages.filter((m) => m.id !== messageId);
  }
  lastMessageId(): Promise<string | null> {
    return Promise.resolve(this.messages.at(-1)?.id ?? null);
  }
  async createRole(_channelId: string, name: string): Promise<string> {
    await sleep(2);
    const id = `role${this.#nextId++}`;
    this.roles.set(id, { name, members: new Set() });
    return id;
  }
  giveRole(roleId: string, userId: string): Promise<boolean> {
    return Promise.resolve(this.roles.get(roleId)?.members.add(userId) !== undefined);
  }
  takeRole(roleId: string, userId: string): Promise<boolean> {
    this.roles.get(roleId)?.members.delete(userId);
    return Promise.resolve(this.roles.has(roleId));
  }
  deleteRole(roleId: string): Promise<void> {
    if (this.failRoleDeletes) return Promise.reject(new Error('Discord is down'));
    this.roles.delete(roleId);
    return Promise.resolve();
  }
  guildOf(): Promise<string> {
    return this.gone ? Promise.reject(new ChannelGoneError()) : Promise.resolve('g');
  }
  get onlyRole() {
    assert.equal(this.roles.size, 1);
    return [...this.roles.values()][0]!;
  }
  get panels(): Panel[] {
    return this.messages.flatMap((m) => m.panel ?? []);
  }
}

const timing = { quietMs: 20, maxWaitMs: 60 };
/** The servers the bot is in. */
const GUILDS: ReadonlySet<string> = new Set(['g']);
const settle = () => sleep(60);
let store: StackStore;
let channel: FakeChannel;
let board: StackBoard;

beforeEach(() => {
  store = new StackStore(':memory:');
  channel = new FakeChannel();
  board = new StackBoard(store, channel, timing);
});

const start = (id = 's1', game = 'Valorant', guildId = 'g') =>
  board.create({ id, channelId: 'c', guildId, hostId: 'host', game, size: 2, time: null }, (panel) => channel.post(panel));
const fillServer = async (from = 0) => {
  for (let i = from; i < MAX_ACTIVE_STACKS_PER_SERVER; i++) await start(`s${i}`);
};
const field = (panel: Panel | null | undefined, name: string) =>
  panel?.embeds[0]?.fields?.find((f) => f.name.startsWith(name))?.value;

test('the host starts as in', async () => {
  await start();
  assert.equal(field(channel.panels[0], 'In'), '<@host>');
});

test('the panel moves to the bottom once chat pauses, leaving one copy', async () => {
  await start();
  for (let i = 0; i < 3; i++) {
    channel.chat();
    board.noteActivity('c');
  }
  await settle();
  assert.equal(channel.panels.length, 1);
  assert.ok(channel.messages.at(-1)?.panel);
  assert.equal(channel.sends, 1);
});

test('nonstop chat cannot hold the panel back forever', async () => {
  await start();
  for (let i = 0; i < 12; i++) {
    board.noteActivity('c');
    await sleep(10);
  }
  assert.ok(channel.sends >= 1);
});

test('several stacks in a channel all move and keep their order', async () => {
  await start('s1', 'Valorant');
  await start('s2', 'Dota');
  channel.chat();
  board.noteActivity('c');
  await settle();
  assert.deepEqual(
    channel.messages.map((m) => m.panel?.embeds[0]?.title),
    [undefined, 'Valorant', 'Dota'],
  );
});

test('a press during a move still shows on the new panel', async () => {
  await start();
  channel.chat();
  board.noteActivity('c');
  await sleep(21);
  await board.respond('s1', 'amy', 'in');
  await settle();
  assert.equal(channel.panels.length, 1);
  assert.equal(field(channel.panels[0], 'In'), '<@host>\n<@amy>');
});

test('a burst of presses is combined into few edits', async () => {
  await start();
  await Promise.all(['a', 'b', 'c', 'd', 'e'].map((user) => board.respond('s1', user, 'out')));
  assert.ok(channel.edits <= 2);
  assert.equal(field(channel.panels[0], 'Out'), '<@a>\n<@b>\n<@c>\n<@d>\n<@e>');
});

test('the time can be changed and removed', async () => {
  await start();
  const description = () => channel.panels[0]?.embeds[0]?.description ?? '';
  await board.setTime('s1', '9pm');
  assert.match(description(), /Time: \*\*9pm\*\*/);
  await board.setTime('s1', null);
  assert.doesNotMatch(description(), /Time/);
});

test('ending leaves only a restart button and stops the panel from moving', async () => {
  await start();
  await Promise.all([board.end('s1', 'admin'), board.end('s1', 'host')]);
  channel.chat();
  board.noteActivity('c');
  await settle();
  assert.equal(channel.sends, 0);
  const buttons = channel.panels[0]?.components.flatMap((row) => row.components);
  assert.deepEqual(buttons?.map((b) => ('label' in b ? b.label : undefined)), ['Restart stack']);
  assert.match(channel.panels[0]?.embeds[0]?.description ?? '', /Ended by <@admin>/);
});

test('restarting brings everyone back in order at the bottom of the channel', async () => {
  await start();
  for (const [user, choice] of [['amy', 'in'], ['bob', 'in'], ['cat', 'tentative'], ['dan', 'out']] as const) {
    await board.respond('s1', user, choice);
  }
  await board.respond('s1', 'host', 'out');
  await board.respond('s1', 'host', 'in');
  await board.setTime('s1', '9pm');
  await board.end('s1', 'host');
  channel.chat();

  assert.deepEqual(await Promise.all([board.restart('s1', 's2'), board.restart('s1', 's3')]), [true, false]);
  assert.equal(channel.panels.length, 1);
  const panel = channel.messages.at(-1)?.panel;
  assert.equal(field(panel, 'In'), '<@amy>\n<@bob>');
  assert.equal(field(panel, 'Reserves'), '<@host>');
  assert.equal(field(panel, 'Tentative'), '<@cat>');
  assert.equal(field(panel, 'Out'), '<@dan>');
  assert.match(panel?.embeds[0]?.description ?? '', /Time: \*\*9pm\*\*/);

  await board.respond('s2', 'amy', 'out');
  assert.equal(field(channel.panels[0], 'In'), '<@bob>\n<@host>');
});

test('a restarted stack gets its own role even if the old one is still waiting to be deleted', async (t) => {
  t.mock.method(console, 'error', () => {});
  await start();
  await board.respond('s1', 'amy', 'in');
  await board.createRole('s1');
  const oldRole = store.get('s1')!.roleId!;
  channel.failRoleDeletes = true;
  await board.end('s1', 'host');
  await board.restart('s1', 's2');
  await board.createRole('s2');
  const newRole = store.get('s2')!.roleId!;
  assert.notEqual(newRole, oldRole);
  assert.deepEqual([...channel.roles.get(newRole)!.members], ['host', 'amy']);
  channel.failRoleDeletes = false;
  await board.resume(GUILDS);
  assert.deepEqual([...channel.roles.keys()], [newRole]);
});

test('an ended stack stays ended when the bot restarts, and can still be restarted', async () => {
  await start();
  await board.end('s1', 'host');
  channel.chat();
  const rebooted = new StackBoard(store, channel, timing);
  await rebooted.resume(GUILDS);
  await settle();
  assert.equal(channel.sends, 0);
  assert.equal(await rebooted.restart('s1', 's2'), true);
  assert.equal(field(channel.panels[0], 'In'), '<@host>');
});

test('a panel deleted by a moderator comes back on the next press', async () => {
  await start();
  channel.messages = [];
  await board.respond('s1', 'amy', 'in');
  assert.equal(channel.panels.length, 1);
});

test('a failed first post leaves no stack behind', async () => {
  const post = () => Promise.reject(new Error('nope'));
  await assert.rejects(
    board.create({ id: 's1', channelId: 'c', guildId: 'g', hostId: 'h', game: 'g', size: 2, time: null }, post),
    /nope/,
  );
  assert.equal(store.get('s1'), undefined);
});

test('stacks in a deleted channel are forgotten', async () => {
  await start();
  channel.gone = true;
  board.noteActivity('c');
  await settle();
  assert.equal(store.get('s1'), undefined);
});

test('resume moves a panel only if people talked while offline', async () => {
  await start();
  await board.resume(GUILDS);
  await settle();
  assert.equal(channel.sends, 0);
  channel.chat();
  await board.resume(GUILDS);
  await settle();
  assert.equal(channel.sends, 1);
});

test('the role follows whoever has a spot', async () => {
  await start();
  await Promise.all(['amy', 'bob'].map((user) => board.respond('s1', user, 'in')));
  await Promise.all([board.createRole('s1'), board.createRole('s1')]);
  assert.match(channel.onlyRole.name, /^Valorant \d{4}$/);
  assert.deepEqual([...channel.onlyRole.members], ['host', 'amy']);
  await board.respond('s1', 'amy', 'out');
  assert.deepEqual([...channel.onlyRole.members], ['host', 'bob']);
});

test('going tentative gives your spot and role to the next reserve', async () => {
  await start();
  await board.respond('s1', 'amy', 'in');
  await board.respond('s1', 'bob', 'in');
  await board.createRole('s1');
  await board.respond('s1', 'amy', 'tentative');
  assert.equal(field(channel.panels[0], 'In'), '<@host>\n<@bob>');
  assert.equal(field(channel.panels[0], 'Tentative'), '<@amy>');
  assert.deepEqual([...channel.onlyRole.members], ['host', 'bob']);
});

test('ending a stack deletes its role, even while it is being created', async () => {
  await start();
  await board.createRole('s1');
  await board.end('s1', 'host');
  assert.equal(channel.roles.size, 0);

  await start('s2');
  await Promise.all([board.createRole('s2'), board.end('s2', 'host')]);
  assert.equal(channel.roles.size, 0);
});

test('a role that could not be deleted is deleted after a restart', async (t) => {
  t.mock.method(console, 'error', () => {});
  await start();
  await board.createRole('s1');
  channel.failRoleDeletes = true;
  await board.end('s1', 'host');
  assert.equal(channel.roles.size, 1);
  channel.failRoleDeletes = false;
  await new StackBoard(store, channel, timing).resume(GUILDS);
  assert.equal(channel.roles.size, 0);
});

test('ended stacks in a deleted channel are forgotten', async () => {
  await start();
  await board.end('s1', 'host');
  await board.channelDeleted('c');
  assert.equal(store.getEnded('s1'), undefined);
});

test('a deleted channel takes its roles with it', async () => {
  await start();
  await board.createRole('s1');
  await board.channelDeleted('c');
  assert.equal(channel.roles.size, 0);
});

test('a role deleted by hand can be created again', async () => {
  await start();
  await board.createRole('s1');
  channel.roles.clear();
  await board.respond('s1', 'amy', 'in');
  assert.equal(store.get('s1')?.roleId, null);
  await board.createRole('s1');
  assert.deepEqual([...channel.onlyRole.members], ['host', 'amy']);
});

test('a response saved just before a shutdown shows after the restart, not when the stack ends', async () => {
  await start();
  await board.respond('s1', 'amy', 'in');
  await board.respond('s1', 'bob', 'in');
  store.respond('s1', 'amy', 'out');
  await new StackBoard(store, channel, timing).resume(GUILDS);
  assert.equal(field(channel.panels[0], 'In'), '<@host>\n<@bob>');
  assert.equal(field(channel.panels[0], 'Out'), '<@amy>');
});

test('a panel that failed to update is replaced shortly after', async () => {
  await start();
  channel.failNextEdit = true;
  await assert.rejects(board.respond('s1', 'amy', 'in'), /Discord is down/);
  await settle();
  assert.equal(channel.panels.length, 1);
  assert.equal(field(channel.panels[0], 'In'), '<@host>\n<@amy>');
});

test('a server can have only so many active stacks, and ending one frees a place', async () => {
  await fillServer();
  const sends = channel.messages.length;
  await assert.rejects(start('extra'), StackLimitError);
  assert.equal(store.get('extra'), undefined);
  assert.equal(channel.messages.length, sends);

  await start('elsewhere', 'Valorant', 'other server');
  assert.ok(store.get('elsewhere'));

  await board.end('s0', 'host');
  await start('extra');
  assert.ok(store.get('extra'));
});

test('a stack cannot be restarted while its server is full', async () => {
  await start('old');
  await board.end('old', 'host');
  await fillServer();
  await assert.rejects(board.restart('old', 'new'), StackLimitError);
  assert.ok(store.getEnded('old'));
  assert.equal(store.get('new'), undefined);
});

test('a server that removes the bot is forgotten, with its roles', async () => {
  await start('s1');
  await board.createRole('s1');
  await start('s2');
  await board.end('s2', 'host');
  await start('elsewhere', 'Valorant', 'other server');

  await board.guildRemoved('g');
  assert.equal(store.get('s1'), undefined);
  assert.equal(store.getEnded('s2'), undefined);
  assert.deepEqual(store.leftoverRoleIds(), []);
  assert.ok(store.get('elsewhere'));
});

test('stacks in a server that removed the bot while it was offline are forgotten on restart', async () => {
  await start('s1');
  await start('gone', 'Valorant', 'left server');
  await board.end('gone', 'host');
  await board.resume(GUILDS);
  assert.ok(store.get('s1'));
  assert.equal(store.getEnded('gone'), undefined);
});

test('stacks saved before servers were recorded learn their server, and count toward its limit', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'stack-bot-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'stacks.db');
  new StackStore(path).close();
  const old = new DatabaseSync(path);
  old.exec("INSERT INTO stacks (id, channel_id, host_id, game, size) VALUES ('legacy', 'c', 'host', 'Dota', 2)");
  old.close();

  store = new StackStore(path);
  t.after(() => store.close());
  board = new StackBoard(store, channel, timing);
  assert.equal(store.get('legacy')?.guildId, null);
  await board.resume(GUILDS);
  assert.equal(store.get('legacy')?.guildId, 'g');
  await fillServer(1);
  await assert.rejects(start('extra'), StackLimitError);
});
