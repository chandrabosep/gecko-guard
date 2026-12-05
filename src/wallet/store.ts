import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isPublicKey } from "../solana/base58.js";

/**
 * Which Solana wallet belongs to which Telegram chat.
 *
 * Only a public address is kept. There is no key here, or anywhere on the
 * server, that could move funds: a trade happens only when the user approves
 * it in their own wallet app.
 */

export type WalletMode =
  /** The user proved ownership by signing a message with this wallet. Portfolio and trading. */
  | "signed"
  /** The user typed the address. Portfolio only: nothing proves the wallet is theirs. */
  | "watch";

export interface WalletLink {
  chatId: number;
  /** Base58 public address. */
  address: string;
  mode: WalletMode;
  /** ISO time the link was made. */
  linkedAt: string;
}

export interface WalletStore {
  get(chatId: number): Promise<WalletLink | null>;
  /** Links a wallet to a chat, replacing whatever the chat had. */
  set(link: WalletLink): Promise<void>;
  /** Returns true when a link was removed. */
  remove(chatId: number): Promise<boolean>;
}

export class MemoryWalletStore implements WalletStore {
  protected wallets = new Map<number, WalletLink>();

  async get(chatId: number): Promise<WalletLink | null> {
    return this.wallets.get(chatId) ?? null;
  }

  async set(link: WalletLink): Promise<void> {
    this.wallets.set(link.chatId, link);
  }

  async remove(chatId: number): Promise<boolean> {
    return this.wallets.delete(chatId);
  }
}

interface FileShape {
  version: 1;
  wallets: WalletLink[];
}

function isWalletLink(value: unknown): value is WalletLink {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(v["chatId"]) &&
    typeof v["address"] === "string" &&
    isPublicKey(v["address"]) &&
    (v["mode"] === "signed" || v["mode"] === "watch") &&
    typeof v["linkedAt"] === "string"
  );
}

export const WALLETS_FILE_NAME = "wallets.json";

/**
 * Wallet links in one small JSON file under DATA_DIR, next to the Alexa links
 * and written the same way: loaded once, kept in memory, rewritten through a
 * temp file and a rename on every change.
 */
export class JsonFileWalletStore extends MemoryWalletStore {
  readonly filePath: string;
  private loaded: Promise<void> | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly onProblem: (message: string) => void = () => undefined,
  ) {
    super();
    this.filePath = join(dataDir, WALLETS_FILE_NAME);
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
      if (!Array.isArray(parsed.wallets)) throw new Error("no wallets array");
      for (const link of parsed.wallets) if (isWalletLink(link)) this.wallets.set(link.chatId, link);
    } catch {
      // Keep the unreadable file for inspection and start empty: users can connect again.
      const aside = `${this.filePath}.unreadable-${Date.now()}`;
      await rename(this.filePath, aside).catch(() => undefined);
      this.onProblem(`could not read ${WALLETS_FILE_NAME}; moved it aside and started with no wallets`);
    }
  }

  private persist(): Promise<void> {
    const run = async () => {
      const body: FileShape = { version: 1, wallets: [...this.wallets.values()] };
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

  override async get(chatId: number): Promise<WalletLink | null> {
    await this.load();
    return super.get(chatId);
  }

  override async set(link: WalletLink): Promise<void> {
    await this.load();
    await super.set(link);
    await this.persist();
  }

  override async remove(chatId: number): Promise<boolean> {
    await this.load();
    const removed = await super.remove(chatId);
    if (removed) await this.persist();
    return removed;
  }
}
