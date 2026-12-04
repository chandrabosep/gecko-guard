import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Where "this Alexa account sends to this Telegram chat" is kept.
 *
 * The interface is deliberately tiny so the JSON file can be swapped for
 * SQLite or Redis later without touching the bot or the skill.
 */

export interface AccountLink {
  /** `context.System.user.userId` from the Alexa request. Changes if the user disables and re-enables the skill. */
  alexaUserId: string;
  /** Telegram chat that receives reports and trade requests. */
  chatId: number;
  /** ISO time the link was made. */
  linkedAt: string;
}

export interface LinkStore {
  /** Telegram chat for an Alexa account, or null when it is not linked. */
  chatFor(alexaUserId: string): Promise<number | null>;
  /** Links an Alexa account to a chat, replacing any earlier link for that account. */
  link(link: AccountLink): Promise<void>;
  /** Removes every Alexa account linked to this chat. Returns how many were removed. */
  unlinkChat(chatId: number): Promise<number>;
  /** How many Alexa accounts send to this chat. */
  countForChat(chatId: number): Promise<number>;
}

export class MemoryLinkStore implements LinkStore {
  protected links = new Map<string, AccountLink>();

  async chatFor(alexaUserId: string): Promise<number | null> {
    return this.links.get(alexaUserId)?.chatId ?? null;
  }

  async link(link: AccountLink): Promise<void> {
    this.links.set(link.alexaUserId, link);
  }

  async unlinkChat(chatId: number): Promise<number> {
    let removed = 0;
    for (const [key, link] of this.links) {
      if (link.chatId !== chatId) continue;
      this.links.delete(key);
      removed++;
    }
    return removed;
  }

  async countForChat(chatId: number): Promise<number> {
    let count = 0;
    for (const link of this.links.values()) if (link.chatId === chatId) count++;
    return count;
  }
}

interface FileShape {
  version: 1;
  links: AccountLink[];
}

function isLink(value: unknown): value is AccountLink {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v["alexaUserId"] === "string" && v["alexaUserId"] !== "" && Number.isSafeInteger(v["chatId"]) && typeof v["linkedAt"] === "string";
}

export const LINKS_FILE_NAME = "links.json";

/**
 * Links in one small JSON file. Loaded once, kept in memory, and rewritten
 * (temp file + rename, so a crash never leaves half a file) on every change.
 * Meant for a single process; that is all long polling allows anyway.
 */
export class JsonFileLinkStore extends MemoryLinkStore {
  readonly filePath: string;
  private loaded: Promise<void> | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly onProblem: (message: string) => void = () => undefined,
  ) {
    super();
    this.filePath = join(dataDir, LINKS_FILE_NAME);
  }

  /** Reads the file (once). A missing file is an empty store. */
  load(): Promise<void> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      const parsed = JSON.parse(text) as Partial<FileShape>;
      if (!Array.isArray(parsed.links)) throw new Error("no links array");
      for (const link of parsed.links) if (isLink(link)) this.links.set(link.alexaUserId, link);
    } catch {
      // Keep the unreadable file for inspection and start empty: users can pair again.
      const aside = `${this.filePath}.unreadable-${Date.now()}`;
      await rename(this.filePath, aside).catch(() => undefined);
      this.onProblem(`could not read ${LINKS_FILE_NAME}; moved it aside and started with no links`);
    }
  }

  private persist(): Promise<void> {
    const run = async () => {
      const body: FileShape = { version: 1, links: [...this.links.values()] };
      await mkdir(dirname(this.filePath), { recursive: true });
      const temp = `${this.filePath}.tmp`;
      await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      await rename(temp, this.filePath);
    };
    // One write at a time, in order. A failed write must not block later ones.
    const next = this.writes.then(run, run);
    this.writes = next.catch(() => undefined);
    return next;
  }

  override async chatFor(alexaUserId: string): Promise<number | null> {
    await this.load();
    return super.chatFor(alexaUserId);
  }

  override async link(link: AccountLink): Promise<void> {
    await this.load();
    await super.link(link);
    await this.persist();
  }

  override async unlinkChat(chatId: number): Promise<number> {
    await this.load();
    const removed = await super.unlinkChat(chatId);
    if (removed > 0) await this.persist();
    return removed;
  }

  override async countForChat(chatId: number): Promise<number> {
    await this.load();
    return super.countForChat(chatId);
  }
}
