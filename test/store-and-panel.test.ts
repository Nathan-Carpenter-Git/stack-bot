import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { customId, parseCustomId, renderOpen } from '../src/panel.ts';
import { StackStore, type NewStack, type Stack } from '../src/store.ts';

const base: Stack & NewStack = {
  id: '1', channelId: 'c', guildId: 'g', messageId: null, hostId: 'h', game: 'Dota', size: 2, time: null, roleId: null, in: [], tentative: [], out: [],
};
const fieldNames = (stack: Stack) => renderOpen(stack).embeds[0]?.fields?.map((f) => f.name);

test('pressing the same button twice keeps your place, switching loses it', () => {
  const store = new StackStore(':memory:');
  store.create(base);
  store.respond('1', 'a', 'in');
  store.respond('1', 'b', 'in');
  store.respond('1', 'a', 'in');
  assert.deepEqual(store.get('1')?.in, ['a', 'b']);
  store.respond('1', 'a', 'out');
  assert.deepEqual(store.get('1')?.out, ['a']);
  store.respond('1', 'a', 'in');
  assert.deepEqual(store.get('1')?.in, ['b', 'a']);
  assert.deepEqual(store.get('1')?.out, []);
});

test('extra players become reserves', () => {
  assert.deepEqual(fieldNames({ ...base, in: ['a', 'b'] }), ['In (2/2)', 'Tentative (0)', 'Out (0)']);
  assert.deepEqual(fieldNames({ ...base, in: ['a', 'b', 'c'] }), ['In (2/2)', 'Tentative (0)', 'Out (0)', 'Reserves (1)']);
});

test('tentative players are listed but do not fill the stack', () => {
  const embed = renderOpen({ ...base, in: ['a'], tentative: ['b', 'c'] }).embeds[0];
  assert.deepEqual(embed?.fields?.map((f) => f.name), ['In (1/2)', 'Tentative (2)', 'Out (0)']);
  assert.equal(embed?.fields?.[1]?.value, '<@b>\n<@c>');
  assert.match(embed?.description ?? '', /Need \*\*1\*\* more/);
});

test('responses and controls have their own button rows', () => {
  const labels = renderOpen(base).components.map((row) => row.components.map((b) => ('label' in b ? b.label : undefined)));
  assert.deepEqual(labels, [['In', 'Tentative', 'Out'], ['Add time', 'Create role', 'End stack']]);
});

test('a database from before Tentative keeps its responses and accepts it', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'stack-bot-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'stacks.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE stacks (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, channel_id TEXT NOT NULL, message_id TEXT,
      host_id TEXT NOT NULL, game TEXT NOT NULL, size INTEGER NOT NULL, time TEXT
    );
    CREATE TABLE responses (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      stack_id TEXT NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      choice TEXT NOT NULL CHECK (choice IN ('in', 'out')),
      UNIQUE (stack_id, user_id)
    );
    INSERT INTO stacks (id, channel_id, host_id, game, size) VALUES ('1', 'c', 'h', 'Dota', 2);
    INSERT INTO responses (seq, stack_id, user_id, choice) VALUES (5, '1', 'h', 'in'), (2, '1', 'a', 'in'), (3, '1', 'b', 'out');
  `);
  old.close();

  // Opening it a second time must leave the migrated table alone.
  for (let i = 0; i < 2; i++) {
    const store = new StackStore(path);
    store.respond('1', 'd', 'tentative');
    const stack = store.get('1');
    assert.deepEqual([stack?.in, stack?.tentative, stack?.out], [['a', 'h'], ['d'], ['b']]);
    assert.equal(stack?.guildId, null);
    store.close();
  }

  const store = new StackStore(path);
  store.end('1', 'h');
  assert.equal(store.get('1'), undefined);
  assert.equal(store.restart('1', '2'), true);
  assert.deepEqual(store.get('2')?.in, ['a', 'h']);
  store.setGuild('c', 'g');
  assert.equal(store.get('2')?.guildId, 'g');
  store.close();
});

test('time is shown only when given', () => {
  const description = (time: string | null) => renderOpen({ ...base, time }).embeds[0]?.description ?? '';
  assert.match(description('8pm'), /Time: \*\*8pm\*\*/);
  assert.doesNotMatch(description(null), /Time/);
});

test('very long lists stay inside the Discord field limit', () => {
  const out = Array.from({ length: 200 }, (_, i) => String(10n ** 18n + BigInt(i)));
  const value = renderOpen({ ...base, out }).embeds[0]?.fields?.find((f) => f.name.startsWith('Out'))?.value ?? '';
  assert.ok(value.length <= 1024);
  assert.match(value, /and \d+ more$/);
});

test('button ids round trip', () => {
  assert.deepEqual(parseCustomId(customId('end', '42')), { action: 'end', stackId: '42' });
  assert.deepEqual(parseCustomId(customId('tentative', '42')), { action: 'tentative', stackId: '42' });
  assert.deepEqual(parseCustomId(customId('restart', '42')), { action: 'restart', stackId: '42' });
  assert.equal(parseCustomId('something:else'), undefined);
});
