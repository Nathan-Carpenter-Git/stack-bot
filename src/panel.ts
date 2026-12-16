import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
  LabelBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type APIActionRowComponent,
  type APIButtonComponent,
  type APIEmbed,
} from 'discord.js';
import type { Stack } from './store.ts';

export type Action = 'in' | 'tentative' | 'out' | 'time' | 'role' | 'end' | 'restart';

export const MAX_TIME_LENGTH = 100;
export const TIME_INPUT_ID = 'time';

export interface Panel {
  embeds: APIEmbed[];
  components: APIActionRowComponent<APIButtonComponent>[];
}

const COLORS = { open: 0x5865f2, full: 0x57f287, ended: 0x80848e };
const MAX_FIELD_LENGTH = 1024;

export function customId(action: Action, stackId: string): string {
  return `stack:${action}:${stackId}`;
}

export function parseCustomId(id: string): { action: Action; stackId: string } | undefined {
  const match = /^stack:(in|tentative|out|time|role|end|restart):(.+)$/.exec(id);
  return match ? { action: match[1] as Action, stackId: match[2]! } : undefined;
}

function button(stack: Stack, action: Action, label: string, style: ButtonStyle): ButtonBuilder {
  return new ButtonBuilder().setCustomId(customId(action, stack.id)).setLabel(label).setStyle(style);
}

export function renderOpen(stack: Stack): Panel {
  const needed = stack.size - stack.in.length;
  const status = needed > 0 ? `Need **${needed}** more` : '**Stack is full!**';
  // Discord allows at most five buttons in a row.
  const responses = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button(stack, 'in', 'In', ButtonStyle.Success),
    button(stack, 'tentative', 'Tentative', ButtonStyle.Primary),
    button(stack, 'out', 'Out', ButtonStyle.Danger),
  );
  const controls = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button(stack, 'time', stack.time === null ? 'Add time' : 'Change time', ButtonStyle.Secondary),
    ...(stack.roleId === null ? [button(stack, 'role', 'Create role', ButtonStyle.Secondary)] : []),
    button(stack, 'end', 'End stack', ButtonStyle.Secondary),
  );
  return {
    embeds: [renderEmbed(stack, status, needed > 0 ? COLORS.open : COLORS.full)],
    components: [responses.toJSON(), controls.toJSON()],
  };
}

export function renderTimeForm(stack: Stack): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId(TIME_INPUT_ID)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('For example: 8pm, or after dinner')
    .setMaxLength(MAX_TIME_LENGTH)
    .setRequired(false);
  if (stack.time !== null) input.setValue(stack.time);
  return new ModalBuilder()
    .setCustomId(customId('time', stack.id))
    .setTitle('Stack time')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('When are you playing?')
        .setDescription('Leave this empty to remove the time.')
        .setTextInputComponent(input),
    );
}

export function renderEnded(stack: Stack, endedBy: string): Panel {
  // The role is deleted with the stack, so a mention of it would show as @deleted-role.
  const withoutRole = { ...stack, roleId: null };
  const controls = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button(stack, 'restart', 'Restart stack', ButtonStyle.Secondary),
  );
  return {
    embeds: [renderEmbed(withoutRole, `Ended by <@${endedBy}>`, COLORS.ended)],
    components: [controls.toJSON()],
  };
}

/** Everyone who is In and has a spot, so not the reserves. */
export function playersOf(stack: Stack): string[] {
  return stack.in.slice(0, stack.size);
}

function renderEmbed(stack: Stack, status: string, color: number): APIEmbed {
  const players = playersOf(stack);
  const reserves = stack.in.slice(stack.size);
  const details = [status];
  if (stack.time !== null) details.push(`Time: **${escapeMarkdown(stack.time)}**`);
  if (stack.roleId !== null) details.push(`Role: <@&${stack.roleId}>`);
  details.push(`Started by <@${stack.hostId}>`);
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(escapeMarkdown(stack.game))
    .setDescription(details.join('\n'))
    .addFields(
      { name: `In (${players.length}/${stack.size})`, value: userList(players), inline: true },
      { name: `Tentative (${stack.tentative.length})`, value: userList(stack.tentative), inline: true },
      { name: `Out (${stack.out.length})`, value: userList(stack.out), inline: true },
    );
  if (reserves.length > 0) {
    embed.addFields({ name: `Reserves (${reserves.length})`, value: userList(reserves), inline: true });
  }
  return embed.toJSON();
}

function userList(userIds: string[]): string {
  if (userIds.length === 0) return 'Nobody yet';
  const lines = userIds.map((id) => `<@${id}>`);
  const full = lines.join('\n');
  if (full.length <= MAX_FIELD_LENGTH) return full;

  let shown = lines.length;
  let text = full;
  while (text.length > MAX_FIELD_LENGTH) {
    shown--;
    text = [...lines.slice(0, shown), `and ${lines.length - shown} more`].join('\n');
  }
  return text;
}
