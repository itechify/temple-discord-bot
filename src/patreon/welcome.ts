import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type ChatInputCommandInteraction,
  type Client,
  Events,
  type Guild,
  type GuildMember,
  InteractionContextType,
  type Message,
  type MessageCreateOptions,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import type { Logger } from "../util/logger";

export interface PatreonWelcomeConfig {
  /** Members who gain this role get a one-time welcome DM. */
  roleId: string;
  /**
   * Channel whose messages are the welcome, sent oldest first as separate DMs, so moderators
   * can change it by editing messages in Discord. Falls back to `message` if unset or unreadable.
   */
  channelId?: string;
  /** Message template. Supports {user} (mention), {name} (display name) and {server}. */
  message: string;
  /** File that records who has already been welcomed, so nobody is welcomed twice. */
  storePath: string;
}

/** `/welcome preview`: moderators DM themselves the welcome. Registered only when enabled. */
export const welcomeCommandData = new SlashCommandBuilder()
  .setName("welcome")
  .setDescription("Patreon welcome DM tools")
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((subcommand) =>
    subcommand
      .setName("preview")
      .setDescription("DM yourself the Patreon welcome exactly as new patrons receive it"),
  );

/**
 * Sends a one-time welcome DM to each member who holds the Patreon role.
 *
 * The welcomed-user file is the only guard, rather than diffing old and new roles, because
 * discord.js reports updates for uncached members as `guildMemberAvailable` with no old state,
 * and Patreon's integration can remove and re-add the role on billing lapses and resyncs.
 * On the very first run everyone who already has the role is recorded without a DM.
 */
export function setupPatreonWelcome(
  client: Client,
  config: PatreonWelcomeConfig,
  logger: Logger,
): void {
  const store = new WelcomedStore(config.storePath);
  let guildId: string | undefined;
  let synced = false;

  const welcome = async (member: GuildMember): Promise<void> => {
    if (!synced || member.guild.id !== guildId || member.user.bot) {
      return;
    }
    if (!member.roles.cache.has(config.roleId) || store.has(member.id)) {
      return;
    }

    // Record first: a failed DM (closed DMs) shouldn't be retried on every later member update.
    store.add([member.id]);

    try {
      for (const payload of (await buildWelcome(member, config, logger)).payloads) {
        await member.send(payload);
      }
      logger.info("Sent Patreon welcome DM.", { userId: member.id, guildId: member.guild.id });
    } catch (error) {
      logger.warn("Unable to send Patreon welcome DM (DMs likely closed).", {
        userId: member.id,
        error,
      });
    }
  };

  const handle = (member: GuildMember) => {
    welcome(member).catch((error) => logger.error("Patreon welcome failed.", error));
  };

  client.on(Events.GuildMemberUpdate, (_oldMember, newMember) => handle(newMember));
  client.on(Events.GuildMemberAvailable, (member) => {
    if (!member.partial) {
      handle(member);
    }
  });
  client.on(Events.GuildMemberAdd, handle);

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== "welcome") {
      return;
    }
    try {
      await handlePreview(interaction, config, logger);
    } catch (error) {
      logger.error("Error handling /welcome preview.", error);
      const content = "Something went wrong while sending the preview.";
      await (interaction.deferred || interaction.replied
        ? interaction.editReply(content)
        : interaction.reply({ content, flags: MessageFlags.Ephemeral })
      ).catch(() => undefined);
    }
  });

  client.once(Events.ClientReady, async (readyClient) => {
    const guild = readyClient.guilds.cache.find((item) => item.roles.cache.has(config.roleId));
    if (!guild) {
      logger.warn("PATREON_ROLE_ID is set but no server the bot is in has that role.", {
        roleId: config.roleId,
      });
      return;
    }

    try {
      await syncExistingMembers(guild, config.roleId, store, logger);
    } catch (error) {
      logger.error("Failed to load server members for Patreon welcomes.", error);
      return;
    }

    guildId = guild.id;
    synced = true;
    logger.info(`Patreon welcomes enabled for role ${config.roleId} in ${guild.name}.`);

    // Welcome anyone who got the role while the bot was offline.
    for (const member of guild.members.cache.values()) {
      await welcome(member);
    }
  });
}

async function syncExistingMembers(
  guild: Guild,
  roleId: string,
  store: WelcomedStore,
  logger: Logger,
): Promise<void> {
  const members = await guild.members.fetch();
  if (!store.isFirstRun) {
    return;
  }

  const patronIds = members
    .filter((member) => !member.user.bot && member.roles.cache.has(roleId))
    .map((member) => member.id);
  store.add(patronIds);
  logger.info(
    `First run: recorded ${patronIds.length} existing patron(s) as already welcomed (no DMs sent).`,
  );
}

async function handlePreview(
  interaction: ChatInputCommandInteraction,
  config: PatreonWelcomeConfig,
  logger: Logger,
): Promise<void> {
  if (!interaction.inCachedGuild()) {
    await interaction.reply({
      content: "Run this command inside the server.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { payloads, problem } = await buildWelcome(interaction.member, config, logger);

  try {
    for (const payload of payloads) {
      await interaction.user.send(payload);
    }
  } catch {
    await interaction.editReply(
      "I couldn't DM you. Turn on Direct Messages for this server (click the server name, then " +
        "Privacy Settings) and try again.",
    );
    return;
  }

  const lines = [`Sent the welcome to your DMs (${payloads.length} message(s)).`];
  if (problem) {
    lines.push(`⚠️ ${problem} New patrons would get the backup message shown in your DMs.`);
  }
  await interaction.editReply(lines.join("\n"));
}

interface Welcome {
  payloads: MessageCreateOptions[];
  /** Why the welcome channel wasn't used, when one is configured. */
  problem?: string;
}

/** Most messages the welcome channel may hold; any older ones would be silently dropped. */
const MAX_WELCOME_MESSAGES = 20;
const DISCORD_MESSAGE_LIMIT = 2000;

async function buildWelcome(
  member: GuildMember,
  config: PatreonWelcomeConfig,
  logger: Logger,
): Promise<Welcome> {
  let problem: string | undefined;
  if (config.channelId) {
    try {
      const messages = await readWelcomeChannel(member.client, config.channelId, logger);
      if (messages.length > 0) {
        return { payloads: messages.flatMap((message) => toDmPayloads(message, member)) };
      }
      problem = "The welcome channel has no messages.";
      logger.warn("Welcome channel has no messages; sending PATREON_WELCOME_MESSAGE instead.");
    } catch (error) {
      problem = `The bot couldn't read the welcome channel <#${config.channelId}> (check it has View Channel and Read Message History there).`;
      logger.error(
        "Unable to read welcome channel; sending PATREON_WELCOME_MESSAGE instead.",
        error,
      );
    }
  }

  const payloads = splitContent(formatMessage(config.message, member)).map((content) => ({
    content,
    allowedMentions: { parse: [] },
  }));
  return { payloads, problem };
}

async function readWelcomeChannel(
  client: Client,
  channelId: string,
  logger: Logger,
): Promise<Message[]> {
  const channel = await client.channels.fetch(channelId);
  if (!channel?.isTextBased()) {
    throw new Error(`Welcome channel ${channelId} is not a text channel the bot can see.`);
  }

  const fetched = await channel.messages.fetch({ limit: MAX_WELCOME_MESSAGES + 1 });
  if (fetched.size > MAX_WELCOME_MESSAGES) {
    logger.warn(
      `Welcome channel has more than ${MAX_WELCOME_MESSAGES} messages; older ones are skipped.`,
    );
  }

  return [...fetched.values()]
    .filter((message) => !message.system)
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .slice(-MAX_WELCOME_MESSAGES);
}

/** Copies one channel message into DM payloads, keeping attachments and suppressed link previews. */
function toDmPayloads(message: Message, member: GuildMember): MessageCreateOptions[] {
  const chunks = message.content ? splitContent(formatMessage(message.content, member)) : [];
  const files = message.attachments.map((attachment) => attachment.url);
  const flags = message.flags.has(MessageFlags.SuppressEmbeds)
    ? MessageFlags.SuppressEmbeds
    : undefined;

  if (chunks.length === 0) {
    return files.length > 0 ? [{ files }] : [];
  }

  return chunks.map((content, index) => ({
    content,
    flags,
    allowedMentions: { parse: [] },
    ...(index === chunks.length - 1 && files.length > 0 ? { files } : {}),
  }));
}

/** Splits text into Discord-sized messages, breaking at line ends where possible. */
function splitContent(text: string): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const line of text.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= DISCORD_MESSAGE_LIMIT) {
      current = candidate;
      continue;
    }

    if (current) {
      chunks.push(current);
    }
    current = line;
    while (current.length > DISCORD_MESSAGE_LIMIT) {
      chunks.push(current.slice(0, DISCORD_MESSAGE_LIMIT));
      current = current.slice(DISCORD_MESSAGE_LIMIT);
    }
  }

  if (current.trim()) {
    chunks.push(current);
  }
  return chunks;
}

function formatMessage(template: string, member: GuildMember): string {
  return template
    .replace(/\\n/g, "\n")
    .replace(/\{user\}/g, `<@${member.id}>`)
    .replace(/\{name\}/g, member.displayName)
    .replace(/\{server\}/g, member.guild.name);
}

class WelcomedStore {
  readonly isFirstRun: boolean;
  private readonly ids: Set<string>;

  constructor(private readonly dataPath: string) {
    const loaded = this.load();
    this.isFirstRun = loaded === undefined;
    this.ids = new Set(loaded ?? []);
  }

  has(userId: string): boolean {
    return this.ids.has(userId);
  }

  add(userIds: string[]): void {
    for (const userId of userIds) {
      this.ids.add(userId);
    }
    this.save();
  }

  /**
   * Returns undefined when there is no usable file. That is treated as a first run, which
   * re-records current patrons silently: a damaged file can never cause a burst of DMs.
   */
  private load(): string[] | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.dataPath, "utf8")) as {
        welcomedUserIds?: unknown;
      };
      if (!Array.isArray(parsed.welcomedUserIds)) {
        return undefined;
      }
      return parsed.welcomedUserIds.filter((id): id is string => typeof id === "string");
    } catch {
      return undefined;
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.dataPath), { recursive: true });
    const tempPath = `${this.dataPath}.tmp`;
    writeFileSync(tempPath, JSON.stringify({ welcomedUserIds: [...this.ids] }));
    renameSync(tempPath, this.dataPath);
  }
}
