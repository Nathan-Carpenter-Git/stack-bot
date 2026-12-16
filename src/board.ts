import { randomInt } from 'node:crypto';
import { playersOf, renderEnded, renderOpen, type Panel } from './panel.ts';
import type { Choice, NewStack, Stack, StackStore } from './store.ts';

/** The few Discord operations the board needs, kept small so tests can fake them. */
export interface Messenger {
  send(channelId: string, panel: Panel): Promise<string>;
  /** Resolves to false if the message no longer exists. */
  edit(channelId: string, messageId: string, panel: Panel): Promise<boolean>;
  /** Succeeds if the message is already gone. */
  delete(channelId: string, messageId: string): Promise<void>;
  lastMessageId(channelId: string): Promise<string | null>;
  /** Creates a role in the server that owns the channel and resolves to its id. */
  createRole(channelId: string, name: string): Promise<string>;
  /** Both resolve to false if the role no longer exists, and succeed if the user has left the server. */
  giveRole(roleId: string, userId: string): Promise<boolean>;
  takeRole(roleId: string, userId: string): Promise<boolean>;
  /** Succeeds if the role is already gone. */
  deleteRole(roleId: string): Promise<void>;
  /** The id of the server that owns the channel. */
  guildOf(channelId: string): Promise<string>;
}

/** Thrown by a Messenger when the channel has been deleted. */
export class ChannelGoneError extends Error {}

/**
 * Each active stack keeps a panel moving in its channel, which costs Discord requests.
 * The limit stops one server from using up the bot's rate limit and slowing it down everywhere else.
 */
export const MAX_ACTIVE_STACKS_PER_SERVER = 10;

/** Thrown when starting or restarting a stack would go over `MAX_ACTIVE_STACKS_PER_SERVER`. */
export class StackLimitError extends Error {
  constructor() {
    super(`A server can have at most ${MAX_ACTIVE_STACKS_PER_SERVER} active stacks`);
  }
}

export interface BoardTiming {
  /** Wait for chat to pause this long before moving panels down. */
  quietMs: number;
  /** In nonstop chat, move panels at least this often. */
  maxWaitMs: number;
}

/**
 * Keeps each active stack's panel current and at the bottom of its channel.
 * Discord has no sticky messages, so "sticking" means reposting the panel and deleting the old one.
 * All writes to a channel go through one queue, so a repost can never race an edit.
 * Role changes use a queue per stack, so slow role updates never hold up the panel.
 */
export class StackBoard {
  readonly #store: StackStore;
  readonly #messenger: Messenger;
  readonly #timing: BoardTiming;
  readonly #queues = new Map<string, Promise<void>>();
  readonly #pendingMoves = new Map<string, { timer: NodeJS.Timeout; deadline: number }>();
  readonly #pendingEdits = new Set<string>();

  constructor(store: StackStore, messenger: Messenger, timing: BoardTiming = { quietMs: 2_000, maxWaitMs: 10_000 }) {
    this.#store = store;
    this.#messenger = messenger;
    this.#timing = timing;
  }

  /**
   * `post` publishes the first panel and resolves to its message id. The host starts as In.
   * Throws `StackLimitError`, before calling `post`, if the server already has the most active stacks it may.
   */
  async create(stack: NewStack, post: (panel: Panel) => Promise<string>): Promise<void> {
    // No await between the check and the insert, so two commands at once cannot both pass it.
    this.#checkLimit(stack.guildId);
    this.#store.create(stack);
    this.#store.respond(stack.id, stack.hostId, 'in');
    await this.#enqueueForChannel(stack.channelId, async () => {
      try {
        this.#store.setMessageId(stack.id, await post(renderOpen(this.#store.get(stack.id)!)));
      } catch (error) {
        this.#store.delete(stack.id);
        throw error;
      }
    });
  }

  async respond(stackId: string, userId: string, choice: Choice): Promise<void> {
    const stack = this.#store.get(stackId);
    if (!stack) return;
    this.#store.respond(stackId, userId, choice);
    await Promise.all([this.#refresh(stack), this.#syncRole(stackId)]);
  }

  async setTime(stackId: string, time: string | null): Promise<void> {
    const stack = this.#store.get(stackId);
    if (!stack) return;
    this.#store.setTime(stackId, time);
    await this.#refresh(stack);
  }

  /** Creates a temporary role such as "Valorant 4827" and gives it to everyone with a spot. */
  async createRole(stackId: string): Promise<void> {
    await this.#enqueue(`role:${stackId}`, async () => {
      const stack = this.#store.get(stackId);
      if (!stack || stack.roleId !== null) return;
      const name = `${stack.game.slice(0, 95)} ${randomInt(1_000, 10_000)}`;
      this.#store.addRole(await this.#messenger.createRole(stack.channelId, name), stackId);
    });
    const stack = this.#store.get(stackId);
    if (stack) await Promise.all([this.#refresh(stack), this.#syncRole(stackId)]);
    // The stack may have ended while Discord was creating the role.
    else await this.#deleteLeftoverRoles();
  }

  async end(stackId: string, endedBy: string): Promise<void> {
    const channelId = this.#store.get(stackId)?.channelId;
    if (channelId === undefined) return;
    try {
      await this.#enqueueForChannel(channelId, async () => {
        const stack = this.#store.get(stackId);
        if (!stack) return;
        this.#store.end(stackId, endedBy);
        if (stack.messageId !== null) {
          await this.#messenger.edit(channelId, stack.messageId, renderEnded(stack, endedBy));
        }
      });
    } finally {
      await this.#deleteLeftoverRoles();
    }
  }

  /**
   * Brings back an ended stack under a new id, with everyone where they were, at the bottom of the channel.
   * Resolves to false if it was already restarted.
   * Throws `StackLimitError` if the server already has the most active stacks it may.
   */
  async restart(endedId: string, newId: string): Promise<boolean> {
    const guildId = this.#store.getEnded(endedId)?.guildId;
    if (guildId) this.#checkLimit(guildId);
    if (!this.#store.restart(endedId, newId)) return false;
    const { channelId } = this.#store.get(newId)!;
    await this.#enqueueForChannel(channelId, async () => {
      try {
        await this.#repost(newId);
      } catch (error) {
        this.noteActivity(channelId);
        throw error;
      }
    });
    return true;
  }

  /** Forgets the stacks of a channel that no longer exists. */
  async channelDeleted(channelId: string): Promise<void> {
    this.#store.deleteChannel(channelId);
    await this.#deleteLeftoverRoles();
  }

  /**
   * Forgets every stack in a server the bot was removed from.
   * Their roles are forgotten too: the bot can no longer delete them, and the server may be gone.
   */
  async guildRemoved(guildId: string): Promise<void> {
    this.#store.deleteGuild(guildId);
    await this.#deleteLeftoverRoles();
  }

  /** Call when anyone else posts in a channel. Moves its panels down once chat settles. */
  noteActivity(channelId: string): void {
    if (this.#store.idsInChannel(channelId).length === 0) return;
    const now = Date.now();
    const pending = this.#pendingMoves.get(channelId);
    clearTimeout(pending?.timer);
    const deadline = pending?.deadline ?? now + this.#timing.maxWaitMs;
    const timer = setTimeout(
      () => {
        this.#pendingMoves.delete(channelId);
        this.#moveToBottom(channelId).catch((error: unknown) => {
          console.error(`Could not move panels in channel ${channelId}:`, error);
        });
      },
      Math.max(0, Math.min(this.#timing.quietMs, deadline - now)),
    );
    this.#pendingMoves.set(channelId, { timer, deadline });
  }

  /**
   * After a restart, finish whatever was interrupted and catch up on channels where people talked.
   * `guildIds` are the servers the bot is in now. Stacks in any other server are forgotten,
   * because the bot may have been removed while it was offline.
   */
  async resume(guildIds: ReadonlySet<string>): Promise<void> {
    await this.#recordGuilds();
    for (const guildId of this.#store.guildIds()) {
      if (guildIds.has(guildId)) continue;
      console.log(`Forgetting the stacks of server ${guildId}, which the bot is no longer in`);
      this.#store.deleteGuild(guildId);
    }
    await this.#deleteLeftoverRoles();
    for (const stackId of this.#store.stackIdsWithRole()) {
      await this.#syncRole(stackId).catch((error: unknown) => {
        console.error(`Could not update the role of stack ${stackId}:`, error);
      });
    }
    for (const channelId of this.#store.channelIds()) {
      try {
        // A panel may have missed its last update, so never trust what it shows.
        for (const id of this.#store.idsInChannel(channelId)) {
          const stack = this.#store.get(id);
          if (stack) await this.#refresh(stack);
        }
        await this.#enqueueForChannel(channelId, async () => {
          const lastMessageId = await this.#messenger.lastMessageId(channelId);
          const newestStack = this.#store.idsInChannel(channelId).at(-1);
          if (newestStack !== undefined && this.#store.get(newestStack)?.messageId !== lastMessageId) {
            this.noteActivity(channelId);
          }
        });
      } catch (error) {
        console.error(`Could not resume stacks in channel ${channelId}:`, error);
      }
    }
  }

  /** Stacks saved before servers were recorded learn their server from their channel. */
  async #recordGuilds(): Promise<void> {
    for (const channelId of this.#store.channelIdsWithoutGuild()) {
      try {
        this.#store.setGuild(channelId, await this.#messenger.guildOf(channelId));
      } catch (error) {
        if (error instanceof ChannelGoneError) this.#store.deleteChannel(channelId);
        else console.error(`Could not find the server of channel ${channelId}:`, error);
      }
    }
  }

  #checkLimit(guildId: string): void {
    if (this.#store.activeCountInGuild(guildId) >= MAX_ACTIVE_STACKS_PER_SERVER) throw new StackLimitError();
  }

  /** Cancels scheduled moves and waits for writes in progress. */
  async stop(): Promise<void> {
    for (const { timer } of this.#pendingMoves.values()) clearTimeout(timer);
    this.#pendingMoves.clear();
    await Promise.all(this.#queues.values());
  }

  /** Updates the panel in place. */
  async #refresh({ id: stackId, channelId }: Stack): Promise<void> {
    // An edit that has not started yet will already include this change.
    if (this.#pendingEdits.has(stackId)) return;
    this.#pendingEdits.add(stackId);
    await this.#enqueueForChannel(channelId, async () => {
      this.#pendingEdits.delete(stackId);
      const current = this.#store.get(stackId);
      if (!current) return;
      try {
        const edited =
          current.messageId !== null &&
          (await this.#messenger.edit(channelId, current.messageId, renderOpen(current)));
        if (!edited) await this.#repost(stackId);
      } catch (error) {
        // The panel is now out of date. Try once more by posting a fresh one shortly.
        this.noteActivity(channelId);
        throw error;
      }
    });
  }

  #moveToBottom(channelId: string): Promise<void> {
    return this.#enqueueForChannel(channelId, async () => {
      for (const id of this.#store.idsInChannel(channelId)) await this.#repost(id);
    });
  }

  /** Sends the new panel before deleting the old one, so a failed send never loses the panel. */
  async #repost(stackId: string): Promise<void> {
    const stack = this.#store.get(stackId);
    if (!stack) return;
    const messageId = await this.#messenger.send(stack.channelId, renderOpen(stack));
    this.#store.setMessageId(stackId, messageId);
    if (stack.messageId !== null) await this.#messenger.delete(stack.channelId, stack.messageId);
  }

  /** Gives the role to players who lack it and takes it from people who lost their spot. */
  #syncRole(stackId: string): Promise<void> {
    if (!this.#store.get(stackId)?.roleId) return Promise.resolve();
    return this.#enqueue(`role:${stackId}`, async () => {
      const stack = this.#store.get(stackId);
      if (!stack || stack.roleId === null) return;
      const { roleId } = stack;
      const wanted = new Set(playersOf(stack));
      const current = new Set(this.#store.roleMembers(roleId));

      let roleExists = true;
      for (const userId of current) {
        if (!roleExists || wanted.has(userId)) continue;
        roleExists = await this.#messenger.takeRole(roleId, userId);
        this.#store.removeRoleMember(roleId, userId);
      }
      for (const userId of wanted) {
        if (!roleExists || current.has(userId)) continue;
        roleExists = await this.#messenger.giveRole(roleId, userId);
        this.#store.addRoleMember(roleId, userId);
      }
      if (!roleExists) {
        // Someone deleted the role by hand. Offer the Create role button again.
        this.#store.deleteRole(roleId);
        await this.#refresh(stack);
      }
    });
  }

  /** Anything that fails here stays recorded and is tried again after the next stack ends or on restart. */
  async #deleteLeftoverRoles(): Promise<void> {
    for (const roleId of this.#store.leftoverRoleIds()) {
      try {
        await this.#messenger.deleteRole(roleId);
        this.#store.deleteRole(roleId);
      } catch (error) {
        console.error(`Could not delete role ${roleId}:`, error);
      }
    }
  }

  #enqueueForChannel(channelId: string, task: () => Promise<void>): Promise<void> {
    return this.#enqueue(`channel:${channelId}`, task).catch(async (error: unknown) => {
      if (!(error instanceof ChannelGoneError)) throw error;
      await this.channelDeleted(channelId);
    });
  }

  #enqueue(key: string, task: () => Promise<void>): Promise<void> {
    const run = (this.#queues.get(key) ?? Promise.resolve()).then(task);
    const settled = run
      .catch(() => {})
      .then(() => {
        if (this.#queues.get(key) === settled) this.#queues.delete(key);
      });
    this.#queues.set(key, settled);
    return run;
  }
}
