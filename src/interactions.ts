import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type ModalSubmitInteraction,
  type PermissionsBitField,
} from 'discord.js';
import { MAX_ACTIVE_STACKS_PER_SERVER, StackLimitError, type StackBoard } from './board.ts';
import { MAX_TIME_LENGTH, parseCustomId, renderTimeForm, TIME_INPUT_ID } from './panel.ts';
import type { Stack, StackStore } from './store.ts';

export const stackCommand = new SlashCommandBuilder()
  .setName('stack')
  .setDescription('Get a stack together for a game')
  .setContexts(InteractionContextType.Guild)
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
  .addStringOption((option) =>
    option.setName('game').setDescription('What are you playing?').setRequired(true).setMaxLength(100),
  )
  .addIntegerOption((option) =>
    option
      .setName('players')
      .setDescription('How many players in total, including you?')
      .setRequired(true)
      .setMinValue(2)
      .setMaxValue(40),
  )
  .addStringOption((option) =>
    option.setName('time').setDescription('When are you playing? For example: 8pm, or after dinner').setMaxLength(MAX_TIME_LENGTH),
  );

export async function handleInteraction(
  interaction: Interaction,
  store: StackStore,
  board: StackBoard,
): Promise<void> {
  if (interaction.isChatInputCommand() && interaction.commandName === stackCommand.name) {
    await startStack(interaction, board);
  } else if (interaction.isButton()) {
    await pressButton(interaction, store, board);
  } else if (interaction.isModalSubmit()) {
    await submitTime(interaction, store, board);
  }
}

const LIMIT_MESSAGE = `This server already has ${MAX_ACTIVE_STACKS_PER_SERVER} active stacks. End one of them first.`;

async function startStack(interaction: ChatInputCommandInteraction, board: StackBoard): Promise<void> {
  // The command is registered for servers only, so this is just for the type.
  if (!interaction.inGuild()) return;
  if (await refuseWithoutPermissions(interaction)) return;

  const game = interaction.options.getString('game', true).trim();
  if (game === '') {
    await replyPrivately(interaction, 'Please give the game a name.');
    return;
  }

  try {
    await startInBoard(interaction, game, board);
  } catch (error) {
    if (!(error instanceof StackLimitError)) throw error;
    await replyPrivately(interaction, LIMIT_MESSAGE);
  }
}

async function startInBoard(interaction: ChatInputCommandInteraction<'cached' | 'raw'>, game: string, board: StackBoard): Promise<void> {
  await board.create(
    {
      id: interaction.id,
      channelId: interaction.channelId,
      guildId: interaction.guildId,
      hostId: interaction.user.id,
      game,
      size: interaction.options.getInteger('players', true),
      time: interaction.options.getString('time')?.trim() || null,
    },
    async (panel) => {
      const response = await interaction.reply({ ...panel, withResponse: true });
      return response.resource!.message!.id;
    },
  );
}

async function pressButton(interaction: ButtonInteraction, store: StackStore, board: StackBoard): Promise<void> {
  const press = parseCustomId(interaction.customId);
  if (!press) return;

  if (press.action === 'restart') {
    await restartStack(interaction, press.stackId, store, board);
    return;
  }

  const stack = store.get(press.stackId);
  if (!stack) {
    await replyPrivately(interaction, 'This stack has already ended.');
    return;
  }

  if (press.action === 'time') {
    if (await refuseTimeChange(interaction, stack)) return;
    await interaction.showModal(renderTimeForm(stack));
    return;
  }

  if (press.action === 'role') {
    await createRole(interaction, stack, board);
    return;
  }

  if (press.action === 'end') {
    if (!isHostOrOwner(interaction, stack)) {
      await replyPrivately(interaction, `Only <@${stack.hostId}> or the server owner can end this stack.`);
      return;
    }
    console.log(`Stack ${stack.id}: ${interaction.user.id} ended it`);
    await interaction.deferUpdate();
    await board.end(stack.id, interaction.user.id);
    return;
  }

  console.log(`Stack ${stack.id}: ${interaction.user.id} pressed ${press.action}`);
  // Acknowledge right away: the panel edit may have to wait its turn in the channel queue.
  await interaction.deferUpdate();
  await board.respond(stack.id, interaction.user.id, press.action);
}

async function restartStack(
  interaction: ButtonInteraction,
  endedId: string,
  store: StackStore,
  board: StackBoard,
): Promise<void> {
  const ended = store.getEnded(endedId);
  if (!ended) {
    await replyPrivately(interaction, 'This stack has already been restarted.');
    return;
  }
  if (!isHostOrOwner(interaction, ended)) {
    await replyPrivately(interaction, `Only <@${ended.hostId}> or the server owner can restart this stack.`);
    return;
  }
  if (await refuseWithoutPermissions(interaction)) return;

  const stackId = interaction.id;
  console.log(`Stack ${endedId}: ${interaction.user.id} restarted it as ${stackId}`);
  await interaction.deferUpdate();
  try {
    if (!(await board.restart(endedId, stackId))) return;
  } catch (error) {
    if (!(error instanceof StackLimitError)) throw error;
    await interaction.followUp({ content: LIMIT_MESSAGE, flags: MessageFlags.Ephemeral });
    return;
  }

  // The old role was deleted when the stack ended.
  if (interaction.appPermissions.has(PermissionFlagsBits.ManageRoles)) {
    await setUpRole(interaction, stackId, board);
  } else {
    await interaction.followUp({
      content: 'The stack is back, but I need the Manage Roles permission in this server to create its role.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

function isHostOrOwner(interaction: ButtonInteraction, stack: Stack): boolean {
  return [stack.hostId, interaction.guild?.ownerId].includes(interaction.user.id);
}

async function createRole(interaction: ButtonInteraction, stack: Stack, board: StackBoard): Promise<void> {
  if (interaction.user.id !== stack.hostId) {
    await replyPrivately(interaction, `Only <@${stack.hostId}> can create a role for this stack.`);
    return;
  }
  if (!interaction.appPermissions.has(PermissionFlagsBits.ManageRoles)) {
    await replyPrivately(interaction, 'I need the Manage Roles permission in this server first.');
    return;
  }
  await interaction.deferUpdate();
  await setUpRole(interaction, stack.id, board);
}

/** Expects the interaction to be acknowledged already. */
async function setUpRole(interaction: ButtonInteraction, stackId: string, board: StackBoard): Promise<void> {
  try {
    await board.createRole(stackId);
  } catch (error) {
    await interaction.followUp({
      content: 'Something went wrong while setting up the role. The server may have reached its role limit.',
      flags: MessageFlags.Ephemeral,
    });
    throw error;
  }
}

async function submitTime(interaction: ModalSubmitInteraction, store: StackStore, board: StackBoard): Promise<void> {
  const form = parseCustomId(interaction.customId);
  if (form?.action !== 'time') return;

  // The stack may have ended, or permissions changed, while the form was open.
  const stack = store.get(form.stackId);
  if (!stack) {
    await replyPrivately(interaction, 'This stack has already ended.');
    return;
  }
  if (await refuseTimeChange(interaction, stack)) return;

  await interaction.deferUpdate();
  await board.setTime(stack.id, interaction.fields.getTextInputValue(TIME_INPUT_ID).trim() || null);
}

/** Tells the user and returns true if they may not change this stack's time. */
async function refuseTimeChange(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  stack: Stack,
): Promise<boolean> {
  const canManageMessages = interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages) ?? false;
  if (interaction.user.id === stack.hostId || canManageMessages) return false;
  await replyPrivately(
    interaction,
    `Only <@${stack.hostId}> or someone with the Manage Messages permission can change the time.`,
  );
  return true;
}

/** Tells the user and returns true if the bot cannot post panels in this channel. */
async function refuseWithoutPermissions(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
): Promise<boolean> {
  const missing = missingPermissions(interaction.appPermissions, interaction.channel?.isThread() ?? false);
  if (missing.length === 0) return false;
  await replyPrivately(interaction, `I need these permissions in this channel first: ${missing.join(', ')}.`);
  return true;
}

/** Reposting the panel is a normal message, which needs permissions that a slash command reply does not. */
function missingPermissions(permissions: Readonly<PermissionsBitField>, inThread: boolean): string[] {
  const required: [bigint, string][] = [
    [PermissionFlagsBits.ViewChannel, 'View Channel'],
    inThread
      ? [PermissionFlagsBits.SendMessagesInThreads, 'Send Messages in Threads']
      : [PermissionFlagsBits.SendMessages, 'Send Messages'],
    [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
  ];
  return required.filter(([flag]) => !permissions.has(flag)).map(([, name]) => name);
}

async function replyPrivately(
  interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction,
  content: string,
): Promise<void> {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
