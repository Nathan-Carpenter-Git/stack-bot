import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Choice = 'in' | 'tentative' | 'out';

export interface Stack {
  id: string;
  channelId: string;
  /** The server the stack is in. Null only for stacks saved before servers were recorded, until `setGuild` fills it in. */
  guildId: string | null;
  messageId: string | null;
  hostId: string;
  game: string;
  size: number;
  /** Free text such as "8pm" or "after dinner". */
  time: string | null;
  /** The temporary Discord role for this stack, if one was created. */
  roleId: string | null;
  /** User ids in the order they pressed In. Anyone past `size` is a reserve. */
  in: string[];
  /** Might play. They do not hold a spot. */
  tentative: string[];
  out: string[];
}

export type NewStack = Pick<Stack, 'id' | 'channelId' | 'hostId' | 'game' | 'size' | 'time'> & { guildId: string };

interface StackRow {
  id: string;
  channel_id: string;
  guild_id: string | null;
  message_id: string | null;
  host_id: string;
  game: string;
  size: number;
  time: string | null;
  ended_by: string | null;
}

const CREATE_RESPONSES = `
  CREATE TABLE IF NOT EXISTS responses (
    seq      INTEGER PRIMARY KEY AUTOINCREMENT,
    stack_id TEXT NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
    user_id  TEXT NOT NULL,
    choice   TEXT NOT NULL CHECK (choice IN ('in', 'tentative', 'out')),
    UNIQUE (stack_id, user_id)
  );
`;

/**
 * Ended stacks are kept so they can be restarted, but only `getEnded` and `restart` see them.
 * Roles are recorded separately and outlive their stack until Discord confirms they are deleted.
 */
export class StackStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS stacks (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        id         TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        guild_id   TEXT,
        message_id TEXT,
        host_id    TEXT NOT NULL,
        game       TEXT NOT NULL,
        size       INTEGER NOT NULL,
        time       TEXT,
        ended_by   TEXT
      );
      CREATE INDEX IF NOT EXISTS stacks_by_channel ON stacks (channel_id);
      ${CREATE_RESPONSES}
      CREATE TABLE IF NOT EXISTS stack_roles (
        role_id  TEXT PRIMARY KEY,
        stack_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS role_members (
        role_id TEXT NOT NULL REFERENCES stack_roles (role_id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        PRIMARY KEY (role_id, user_id)
      );
    `);
    this.#allowTentative();
    this.#allowEnded();
    this.#recordGuild();
  }

  /** Databases from before the per-server limit have no guild column. Their stacks get one from `setGuild`. */
  #recordGuild(): void {
    const columns = this.#db.prepare('PRAGMA table_info(stacks)').all();
    if (!columns.some((column) => column.name === 'guild_id')) {
      this.#db.exec('ALTER TABLE stacks ADD COLUMN guild_id TEXT');
    }
    this.#db.exec('CREATE INDEX IF NOT EXISTS stacks_by_guild ON stacks (guild_id)');
  }

  /** Databases from before stacks could be restarted have no place to record who ended one. */
  #allowEnded(): void {
    const columns = this.#db.prepare('PRAGMA table_info(stacks)').all();
    if (columns.some((column) => column.name === 'ended_by')) return;
    this.#db.exec('ALTER TABLE stacks ADD COLUMN ended_by TEXT');
  }

  /** Databases from before Tentative existed reject it, and SQLite can only change a CHECK by rebuilding the table. */
  #allowTentative(): void {
    const table = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'responses'").get();
    if ((table?.sql as string).includes("'tentative'")) return;
    this.#db.exec(`
      BEGIN;
      ALTER TABLE responses RENAME TO old_responses;
      ${CREATE_RESPONSES}
      INSERT INTO responses (seq, stack_id, user_id, choice) SELECT seq, stack_id, user_id, choice FROM old_responses;
      DROP TABLE old_responses;
      COMMIT;
    `);
  }

  create(stack: NewStack): void {
    this.#db
      .prepare('INSERT INTO stacks (id, channel_id, guild_id, host_id, game, size, time) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(stack.id, stack.channelId, stack.guildId, stack.hostId, stack.game, stack.size, stack.time);
  }

  /** An active stack. */
  get(id: string): Stack | undefined {
    const row = this.#row(id);
    return row?.ended_by === null ? this.#toStack(row) : undefined;
  }

  getEnded(id: string): Stack | undefined {
    const row = this.#row(id);
    return row && row.ended_by !== null ? this.#toStack(row) : undefined;
  }

  #row(id: string): StackRow | undefined {
    return this.#db.prepare('SELECT * FROM stacks WHERE id = ?').get(id) as StackRow | undefined;
  }

  #toStack(row: StackRow): Stack {
    const { id } = row;
    const responses = this.#db
      .prepare('SELECT user_id, choice FROM responses WHERE stack_id = ? ORDER BY seq')
      .all(id) as unknown as { user_id: string; choice: Choice }[];
    const role = this.#db.prepare('SELECT role_id FROM stack_roles WHERE stack_id = ?').get(id);
    const usersWho = (choice: Choice) => responses.filter((r) => r.choice === choice).map((r) => r.user_id);
    return {
      id: row.id,
      channelId: row.channel_id,
      guildId: row.guild_id,
      messageId: row.message_id,
      hostId: row.host_id,
      game: row.game,
      size: row.size,
      time: row.time,
      roleId: (role?.role_id as string | undefined) ?? null,
      in: usersWho('in'),
      tentative: usersWho('tentative'),
      out: usersWho('out'),
    };
  }

  /** Active stack ids in a channel, oldest first. */
  idsInChannel(channelId: string): string[] {
    const rows = this.#db.prepare('SELECT id FROM stacks WHERE channel_id = ? AND ended_by IS NULL ORDER BY seq').all(channelId);
    return rows.map((row) => row.id as string);
  }

  channelIds(): string[] {
    return this.#db
      .prepare('SELECT DISTINCT channel_id FROM stacks WHERE ended_by IS NULL')
      .all()
      .map((row) => row.channel_id as string);
  }

  /** How many stacks are active in a server. */
  activeCountInGuild(guildId: string): number {
    const row = this.#db
      .prepare('SELECT COUNT(*) AS count FROM stacks WHERE guild_id = ? AND ended_by IS NULL')
      .get(guildId);
    return row?.count as number;
  }

  /** Every server that has a stack, ended ones included. */
  guildIds(): string[] {
    return this.#db
      .prepare('SELECT DISTINCT guild_id FROM stacks WHERE guild_id IS NOT NULL')
      .all()
      .map((row) => row.guild_id as string);
  }

  /** Channels with stacks saved before servers were recorded. */
  channelIdsWithoutGuild(): string[] {
    return this.#db
      .prepare('SELECT DISTINCT channel_id FROM stacks WHERE guild_id IS NULL')
      .all()
      .map((row) => row.channel_id as string);
  }

  setGuild(channelId: string, guildId: string): void {
    this.#db.prepare('UPDATE stacks SET guild_id = ? WHERE channel_id = ?').run(guildId, channelId);
  }

  setMessageId(id: string, messageId: string): void {
    this.#db.prepare('UPDATE stacks SET message_id = ? WHERE id = ?').run(messageId, id);
  }

  setTime(id: string, time: string | null): void {
    this.#db.prepare('UPDATE stacks SET time = ? WHERE id = ?').run(time, id);
  }

  /** Repeating the same choice keeps your place in line. Changing it sends you to the back. */
  respond(id: string, userId: string, choice: Choice): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO responses (stack_id, user_id, choice)
         SELECT ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM responses WHERE stack_id = ? AND user_id = ? AND choice = ?)`,
      )
      .run(id, userId, choice, id, userId, choice);
  }

  addRole(roleId: string, stackId: string): void {
    this.#db.prepare('INSERT INTO stack_roles (role_id, stack_id) VALUES (?, ?)').run(roleId, stackId);
  }

  deleteRole(roleId: string): void {
    this.#db.prepare('DELETE FROM stack_roles WHERE role_id = ?').run(roleId);
  }

  /** Users who currently have the role on Discord, as far as we know. */
  roleMembers(roleId: string): string[] {
    const rows = this.#db.prepare('SELECT user_id FROM role_members WHERE role_id = ?').all(roleId);
    return rows.map((row) => row.user_id as string);
  }

  addRoleMember(roleId: string, userId: string): void {
    this.#db.prepare('INSERT OR IGNORE INTO role_members (role_id, user_id) VALUES (?, ?)').run(roleId, userId);
  }

  removeRoleMember(roleId: string, userId: string): void {
    this.#db.prepare('DELETE FROM role_members WHERE role_id = ? AND user_id = ?').run(roleId, userId);
  }

  stackIdsWithRole(): string[] {
    const rows = this.#db
      .prepare('SELECT stack_id FROM stack_roles WHERE stack_id IN (SELECT id FROM stacks WHERE ended_by IS NULL)')
      .all();
    return rows.map((row) => row.stack_id as string);
  }

  /** Roles whose stack has ended but which have not been deleted from Discord yet. */
  leftoverRoleIds(): string[] {
    const rows = this.#db
      .prepare('SELECT role_id FROM stack_roles WHERE stack_id NOT IN (SELECT id FROM stacks WHERE ended_by IS NULL)')
      .all();
    return rows.map((row) => row.role_id as string);
  }

  end(id: string, endedBy: string): void {
    this.#db.prepare('UPDATE stacks SET ended_by = ? WHERE id = ? AND ended_by IS NULL').run(endedBy, id);
  }

  /**
   * Replaces an ended stack with an active copy, keeping everyone's response and place in line.
   * The new id keeps it apart from the old role, which may still be waiting to be deleted.
   * Returns false if the stack is not there to restart.
   */
  restart(endedId: string, newId: string): boolean {
    if (!this.getEnded(endedId)) return false;
    this.#db.exec('BEGIN');
    try {
      this.#db
        .prepare(
          `INSERT INTO stacks (id, channel_id, guild_id, message_id, host_id, game, size, time)
           SELECT ?, channel_id, guild_id, message_id, host_id, game, size, time FROM stacks WHERE id = ?`,
        )
        .run(newId, endedId);
      this.#db
        .prepare(
          `INSERT INTO responses (stack_id, user_id, choice)
           SELECT ?, user_id, choice FROM responses WHERE stack_id = ? ORDER BY seq`,
        )
        .run(newId, endedId);
      this.delete(endedId);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    return true;
  }

  delete(id: string): void {
    this.#db.prepare('DELETE FROM stacks WHERE id = ?').run(id);
  }

  /** Deletes every stack in a channel, ended ones included. */
  deleteChannel(channelId: string): void {
    this.#db.prepare('DELETE FROM stacks WHERE channel_id = ?').run(channelId);
  }

  /** Deletes every stack in a server, ended ones included. Their roles are left for `leftoverRoleIds`. */
  deleteGuild(guildId: string): void {
    this.#db.prepare('DELETE FROM stacks WHERE guild_id = ?').run(guildId);
  }

  close(): void {
    this.#db.close();
  }
}
