import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Client, Events, type Guild, type GuildMember } from "discord.js";
import type { Logger } from "../util/logger";

export interface PatreonWelcomeConfig {
  /** Members who gain this role get a one-time welcome DM. */
  roleId: string;
  /** Message template. Supports {user} (mention), {name} (display name) and {server}. */
  message: string;
  /** File that records who has already been welcomed, so nobody is welcomed twice. */
  storePath: string;
}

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
      await member.send({
        content: formatMessage(config.message, member),
        allowedMentions: { parse: [] },
      });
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
