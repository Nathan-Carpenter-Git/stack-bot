import { DiscordAPIError, MessageFlags, RESTJSONErrorCodes, type Client, type Guild, type SendableChannels } from 'discord.js';
import { ChannelGoneError, type Messenger } from './board.ts';

function hasCode(error: unknown, code: RESTJSONErrorCodes): boolean {
  return error instanceof DiscordAPIError && error.code === code;
}

export function createMessenger(client: Client): Messenger {
  async function withChannel<T>(channelId: string, action: (channel: SendableChannels) => Promise<T>): Promise<T> {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isSendable()) throw new Error(`Channel ${channelId} does not accept messages`);
      return await action(channel);
    } catch (error) {
      if (hasCode(error, RESTJSONErrorCodes.UnknownChannel)) throw new ChannelGoneError();
      throw error;
    }
  }

  /** Roles are always cached, so a role that no server has was deleted, unless a server is missing in an outage. */
  function guildWithRole(roleId: string): Guild | undefined {
    const guild = client.guilds.cache.find((g) => g.roles.cache.has(roleId));
    if (!guild && client.guilds.cache.some((g) => !g.available)) {
      throw new Error(`Cannot look up role ${roleId} while a server is unavailable`);
    }
    return guild;
  }

  async function changeMember(change: () => Promise<unknown>): Promise<boolean> {
    try {
      await change();
      return true;
    } catch (error) {
      if (hasCode(error, RESTJSONErrorCodes.UnknownRole)) return false;
      if (hasCode(error, RESTJSONErrorCodes.UnknownMember)) return true;
      throw error;
    }
  }

  return {
    send: (channelId, panel) =>
      withChannel(channelId, async (channel) => {
        // Reposts happen often, so they must never notify anyone.
        const message = await channel.send({
          ...panel,
          flags: MessageFlags.SuppressNotifications,
          allowedMentions: { parse: [] },
        });
        return message.id;
      }),

    edit: (channelId, messageId, panel) =>
      withChannel(channelId, async (channel) => {
        try {
          await channel.messages.edit(messageId, panel);
          return true;
        } catch (error) {
          if (hasCode(error, RESTJSONErrorCodes.UnknownMessage)) return false;
          throw error;
        }
      }),

    delete: (channelId, messageId) =>
      withChannel(channelId, async (channel) => {
        try {
          await channel.messages.delete(messageId);
        } catch (error) {
          if (!hasCode(error, RESTJSONErrorCodes.UnknownMessage)) throw error;
        }
      }),

    lastMessageId: (channelId) => withChannel(channelId, (channel) => Promise.resolve(channel.lastMessageId ?? null)),

    createRole: (channelId, name) =>
      withChannel(channelId, async (channel) => {
        if (channel.isDMBased()) throw new Error(`Channel ${channelId} is not in a server`);
        // No permissions of its own: the role exists only to be mentioned.
        const role = await channel.guild.roles.create({ name, permissions: [], mentionable: true, reason: 'New stack' });
        return role.id;
      }),

    giveRole: async (roleId, userId) => {
      const guild = guildWithRole(roleId);
      return guild !== undefined && changeMember(() => guild.members.addRole({ user: userId, role: roleId }));
    },

    takeRole: async (roleId, userId) => {
      const guild = guildWithRole(roleId);
      return guild !== undefined && changeMember(() => guild.members.removeRole({ user: userId, role: roleId }));
    },

    guildOf: (channelId) =>
      withChannel(channelId, (channel) => {
        if (channel.isDMBased()) throw new Error(`Channel ${channelId} is not in a server`);
        return Promise.resolve(channel.guildId);
      }),

    deleteRole: async (roleId) => {
      try {
        await guildWithRole(roleId)?.roles.delete(roleId, 'Stack ended');
      } catch (error) {
        if (!hasCode(error, RESTJSONErrorCodes.UnknownRole)) throw error;
      }
    },
  };
}
