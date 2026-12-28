import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BlobRecord,
  Card,
  CardGroup,
  Character,
  CharacterSettings,
  MediaGroup,
  Message,
} from "./types.js";

export interface MirrorEvent {
  seq: number;
  type: string;
  payload: any;
  createdAt: number;
}

export interface SelectedImportData {
  character: Character;
  settings: CharacterSettings;
  groups: CardGroup[];
  cards: Card[];
  mediaGroups?: MediaGroup[];
  blobs: Array<{ record: BlobRecord; mime: string; buffer: Buffer }>;
}

export class RelayStore {
  readonly db: Database.Database;
  readonly dataDir: string;
  readonly blobsDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.blobsDir = path.join(dataDir, "blobs");
    fs.mkdirSync(this.blobsDir, { recursive: true });
    this.db = new Database(path.join(dataDir, "relay.sqlite"));
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = OFF");
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS card_groups (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS media_groups (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blobs (
        id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        path TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mirror_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wechat_contexts (
        user_id TEXT PRIMARY KEY,
        context_token TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  getMeta<T = any>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return row.value as T;
    }
  }

  setMeta(key: string, value: unknown) {
    this.db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(key, JSON.stringify(value));
  }

  deleteMeta(key: string) {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  getCharacter(): Character | null {
    return this.getMeta<Character>("character");
  }

  getSettings(): CharacterSettings {
    return this.getMeta<CharacterSettings>("settings") || {};
  }

  getSelectedCharacterId(): string | null {
    return this.getCharacter()?.id || null;
  }

  listGroups(): CardGroup[] {
    return (this.db.prepare("SELECT data FROM card_groups").all() as Array<{ data: string }>)
      .map((row) => JSON.parse(row.data) as CardGroup);
  }

  listCards(): Card[] {
    return (this.db.prepare("SELECT data FROM cards ORDER BY updated_at ASC").all() as Array<{ data: string }>)
      .map((row) => JSON.parse(row.data) as Card);
  }

  listMediaGroups(): MediaGroup[] {
    return (this.db.prepare("SELECT data FROM media_groups").all() as Array<{ data: string }>)
      .map((row) => JSON.parse(row.data) as MediaGroup);
  }

  listMessages(limit = 5000): Message[] {
    const safeLimit = Math.max(1, Math.min(limit, 50000));
    const rows = this.db
      .prepare("SELECT data FROM messages ORDER BY created_at ASC LIMIT ?")
      .all(safeLimit) as Array<{ data: string }>;
    return rows.map((row) => JSON.parse(row.data) as Message);
  }

  getRecentMessages(limit = 100): Message[] {
    const rows = this.db
      .prepare("SELECT data FROM messages ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ data: string }>;
    return rows.map((row) => JSON.parse(row.data) as Message).reverse();
  }

  insertMessage(message: Message): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO messages (id, data, created_at) VALUES (?, ?, ?)")
      .run(message.id, JSON.stringify(message), message.createdAt || Date.now());
    return result.changes > 0;
  }

  addMediaGroup(group: MediaGroup) {
    this.db
      .prepare(
        "INSERT INTO media_groups (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data"
      )
      .run(group.groupId, JSON.stringify(group));
  }

  getMediaGroup(id: string): MediaGroup | null {
    const row = this.db.prepare("SELECT data FROM media_groups WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as MediaGroup) : null;
  }

  addMirrorEvent(type: string, payload: any) {
    this.db
      .prepare("INSERT INTO mirror_events (type, payload, created_at) VALUES (?, ?, ?)")
      .run(type, JSON.stringify(payload ?? {}), Date.now());
  }

  listMirrorEvents(afterSeq = 0, limit = 500): MirrorEvent[] {
    const rows = this.db
      .prepare("SELECT seq, type, payload, created_at FROM mirror_events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(afterSeq, limit) as Array<{ seq: number; type: string; payload: string; created_at: number }>;
    return rows.map((row) => ({
      seq: row.seq,
      type: row.type,
      payload: JSON.parse(row.payload),
      createdAt: row.created_at,
    }));
  }

  getMirrorHeadSeq(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM mirror_events").get() as { seq: number };
    return row.seq || 0;
  }

  getMirrorSnapshot() {
    const latestSeq = this.getMirrorHeadSeq();
    return {
      version: 1,
      seq: latestSeq,
      character: this.getCharacter(),
      settings: this.getSettings(),
      groups: this.listGroups(),
      cards: this.listCards(),
      mediaGroups: this.listMediaGroups(),
      messages: this.listMessages(),
      blobs: this.listBlobMeta(),
    };
  }

  addBlobBuffer(id: string, mime: string, buffer: Buffer): string {
    const fileName = crypto.createHash("sha256").update(id).digest("hex");
    const relativePath = `blobs/${fileName}`;
    const fullPath = path.join(this.dataDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, buffer);
    this.db
      .prepare(
        "INSERT INTO blobs (id, mime, size, path) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET mime = excluded.mime, size = excluded.size, path = excluded.path"
      )
      .run(id, mime || "application/octet-stream", buffer.length, relativePath);
    return fullPath;
  }

  saveBlobFromDataUri(blob: BlobRecord): boolean {
    if (typeof blob?.data !== "string") return false;
    const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(blob.data);
    if (!match) return false;
    const mime = blob.mime || match[1] || "application/octet-stream";
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length) return false;
    this.addBlobBuffer(blob.id, mime, buffer);
    return true;
  }

  listBlobMeta(): Array<{ id: string; mime: string; size: number }> {
    return this.db.prepare("SELECT id, mime, size FROM blobs").all() as Array<{ id: string; mime: string; size: number }>;
  }

  getBlobMeta(id: string): { id: string; mime: string; size: number; path: string } | null {
    const row = this.db.prepare("SELECT id, mime, size, path FROM blobs WHERE id = ?").get(id) as
      | { id: string; mime: string; size: number; path: string }
      | undefined;
    return row || null;
  }

  getBlobPath(id: string): string | null {
    const meta = this.getBlobMeta(id);
    if (!meta) return null;
    const full = path.join(this.dataDir, meta.path);
    return fs.existsSync(full) ? full : null;
  }

  getBlobBuffer(id: string): Buffer | null {
    const full = this.getBlobPath(id);
    return full ? fs.readFileSync(full) : null;
  }

  updateCard(cardId: string, patch: Partial<Card>): Card | null {
    const row = this.db.prepare("SELECT data FROM cards WHERE id = ?").get(cardId) as { data: string } | undefined;
    if (!row) return null;
    const existing = JSON.parse(row.data) as Card;
    const next = { ...existing, ...patch, id: cardId, updatedAt: Date.now() } as Card;
    this.db.prepare("UPDATE cards SET data = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), Date.now(), cardId);
    return next;
  }

  upsertCard(card: Card): Card {
    const next = { ...card, updatedAt: card.updatedAt || Date.now() } as Card;
    this.db
      .prepare("INSERT INTO cards (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
      .run(next.id, JSON.stringify(next), next.updatedAt || Date.now());
    return next;
  }

  upsertGroup(group: CardGroup) {
    this.db
      .prepare("INSERT INTO card_groups (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(group.id, JSON.stringify(group));
  }

  deleteCard(cardId: string): boolean {
    return this.db.prepare("DELETE FROM cards WHERE id = ?").run(cardId).changes > 0;
  }

  saveCharacterSettings(character: Character, settings: CharacterSettings) {
    this.setMeta("character", character);
    this.setMeta("settings", settings);
  }

  replaceSelection(data: SelectedImportData) {
    const previousId = this.getSelectedCharacterId();
    const sameCharacter = previousId === data.character.id;
    const tx = this.db.transaction(() => {
      this.setMeta("character", data.character);
      this.setMeta("settings", data.settings);
      this.db.prepare("DELETE FROM card_groups").run();
      this.db.prepare("DELETE FROM cards").run();
      if (!sameCharacter) {
        this.db.prepare("DELETE FROM messages").run();
        this.db.prepare("DELETE FROM media_groups").run();
      }
      const groupStmt = this.db.prepare("INSERT INTO card_groups (id, data) VALUES (?, ?)");
      for (const group of data.groups) groupStmt.run(group.id, JSON.stringify(group));
      const cardStmt = this.db.prepare("INSERT INTO cards (id, data, updated_at) VALUES (?, ?, ?)");
      for (const card of data.cards) {
        cardStmt.run(card.id, JSON.stringify(card), card.updatedAt || Date.now());
      }
    });
    tx();
    for (const blob of data.blobs) {
      this.addBlobBuffer(blob.record.id, blob.mime, blob.buffer);
    }
    this.addMirrorEvent("snapshot.updated", { reason: "import" });
  }

  getWeChatAccount(): { token: string; accountId: string; baseUrl: string; userId?: string } | null {
    return this.getMeta("wechat.account");
  }

  setWeChatAccount(account: { token: string; accountId: string; baseUrl: string; userId?: string } | null) {
    if (account) this.setMeta("wechat.account", account);
    else this.deleteMeta("wechat.account");
  }

  getWeChatSyncBuf(): string {
    return this.getMeta<string>("wechat.syncBuf") || "";
  }

  setWeChatSyncBuf(buf: string) {
    this.setMeta("wechat.syncBuf", buf);
  }

  getContextToken(userId: string): string | null {
    const row = this.db.prepare("SELECT context_token FROM wechat_contexts WHERE user_id = ?").get(userId) as
      | { context_token: string }
      | undefined;
    return row?.context_token || null;
  }

  setContextToken(userId: string, token: string) {
    this.db
      .prepare(
        "INSERT INTO wechat_contexts (user_id, context_token, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET context_token = excluded.context_token, updated_at = excluded.updated_at"
      )
      .run(userId, token, Date.now());
  }
}
