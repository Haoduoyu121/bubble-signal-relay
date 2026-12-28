import crypto from "node:crypto";
import type { MediaGroup, Message } from "../types.js";
import type { RelayStore } from "../db.js";
import type { ReplyEngine } from "../engine/replyEngine.js";
import { WeChatILinkClient } from "./ilink.js";

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function getTextFromItems(items: any[]): string {
  for (const item of items) {
    if (item?.type === 1 && item?.text_item?.text != null) return String(item.text_item.text);
    if (item?.type === 3 && item?.voice_item?.text) return String(item.voice_item.text);
  }
  return "";
}

function getWeChatMessageId(message: any): string {
  const top = message?.message_id;
  if (typeof top === "string" && top.trim()) return top.trim();
  if (typeof top === "number") return String(top);
  for (const item of message?.item_list || []) {
    if (item?.msg_id) return String(item.msg_id);
  }
  return "";
}

export class WeChatRuntime {
  private active = false;
  private loopPromise: Promise<void> | null = null;
  private lastError = "";
  private lastPollAt = 0;
  private processedMessageIds: string[] = [];
  private processing: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: RelayStore,
    private readonly engine: ReplyEngine,
    private readonly client: WeChatILinkClient
  ) {
    this.processedMessageIds = this.store.getMeta<string[]>("wechat.seenMessageIds") || [];
  }

  getStatus() {
    const account = this.store.getWeChatAccount();
    return {
      configured: !!account,
      running: this.active,
      accountId: account?.accountId,
      userId: account?.userId,
      lastError: this.lastError || undefined,
      lastPollAt: this.lastPollAt || undefined,
    };
  }

  start() {
    if (this.active) return;
    const account = this.store.getWeChatAccount();
    if (!account) return;
    this.active = true;
    this.lastError = "";
    this.loopPromise = this.loop().finally(() => {
      this.active = false;
      this.loopPromise = null;
    });
  }

  async stop() {
    this.active = false;
    if (this.loopPromise) await this.loopPromise.catch(() => undefined);
    await this.processing.catch(() => undefined);
  }

  async restart() {
    await this.stop();
    this.start();
  }

  setAccountAndRestart() {
    this.active = false;
    setTimeout(() => this.start(), 50);
  }

  private markSeen(messageId: string): boolean {
    if (!messageId) return false;
    if (this.processedMessageIds.includes(messageId)) return true;
    this.processedMessageIds.push(messageId);
    if (this.processedMessageIds.length > 1500) {
      this.processedMessageIds = this.processedMessageIds.slice(-1500);
    }
    this.store.setMeta("wechat.seenMessageIds", this.processedMessageIds);
    return false;
  }

  private async loop() {
    while (this.active) {
      const account = this.store.getWeChatAccount();
      if (!account) break;
      try {
        const response = await this.client.getUpdates(account, this.store.getWeChatSyncBuf());
        this.lastPollAt = Date.now();
        if (typeof response?.get_updates_buf === "string") {
          this.store.setWeChatSyncBuf(response.get_updates_buf);
        }
        if (response?.ret && response.ret !== 0) {
          this.lastError = `微信 long-poll 返回 ret=${response.ret} ${response.errmsg || ""}`;
        }
        for (const message of response?.msgs || []) {
          await this.handleMessage(message, account);
        }
      } catch (error: any) {
        this.lastError = String(error?.message || error);
        await sleep(2500);
      }
    }
  }

  private enqueue(task: () => Promise<void>) {
    this.processing = this.processing.then(task).catch((error: any) => {
      this.lastError = String(error?.message || error);
      console.error("[wechat] queued processing failed", this.lastError);
    });
  }

  private async handleMessage(message: any, account: { token: string; accountId: string; baseUrl: string; userId?: string }) {
    if (!message || message.message_type === 2) return;
    const from = String(message.from_user_id || "");
    if (!from) return;
    if (message.context_token) this.store.setContextToken(from, String(message.context_token));
    const messageId = getWeChatMessageId(message);
    if (this.markSeen(messageId)) return;

    const items = Array.isArray(message.item_list) ? message.item_list : [];
    const text = getTextFromItems(items);
    const images: Array<{ buffer: Buffer; mime: string }> = [];
    for (const item of items) {
      if (item?.type === 2) {
        try {
          const media = await this.client.downloadImage(item);
          if (media) images.push(media);
        } catch (error: any) {
          console.warn("[wechat] image download failed", error?.message || error);
        }
      }
    }

    const contextToken = String(message.context_token || this.store.getContextToken(from) || "");
    const send = async (reply: Message) => {
      if (!reply || reply.role !== "character") return;
      if (!contextToken) return;
      try {
        if (reply.kind === "audio" && reply.audioBlobId) {
          const path = this.store.getBlobPath(reply.audioBlobId);
          const meta = this.store.getBlobMeta(reply.audioBlobId);
          if (path && meta) {
            const extension = String(meta.mime || "").includes("wav") ? "wav" : String(meta.mime || "").includes("ogg") ? "ogg" : "mp3";
            try {
              await this.client.sendFile(account, from, path, meta.mime || "audio/mpeg", `voice.${extension}`, contextToken);
              return;
            } catch (error: any) {
              this.lastError = String(error?.message || error);
              console.error("[wechat] send audio failed, falling back to text", this.lastError);
            }
          }
          if (reply.content) await this.client.sendText(account, from, reply.content, contextToken, reply.wechatRefMsg);
          return;
        }
        if (reply.kind === "media_group" && reply.mediaGroupId) {
          const group = this.store.getMediaGroup(reply.mediaGroupId);
          for (const attachment of group?.attachments || []) {
            const blobId = attachment.blobId;
            if (!blobId) continue;
            const path = this.store.getBlobPath(blobId);
            const meta = this.store.getBlobMeta(blobId);
            if (!path || !meta) continue;
            if (String(meta.mime || "").startsWith("image/")) {
              await this.client.sendImage(account, from, path, meta.mime, contextToken);
            }
          }
          return;
        }
        if (reply.content) await this.client.sendText(account, from, reply.content, contextToken);
      } catch (error: any) {
        this.lastError = String(error?.message || error);
        console.error("[wechat] send reply failed", this.lastError);
      }
    };

    this.enqueue(async () => {
      if (images.length > 0) {
        const roomId = this.store.getCharacter()?.id || "";
        if (!roomId) return;
        const localMessageId = crypto.randomUUID();
        const groupId = crypto.randomUUID();
        const attachments = [];
        for (let i = 0; i < images.length; i += 1) {
          const blobId = `wx-${messageId || localMessageId}-${i}`;
          this.store.addBlobBuffer(blobId, images[i].mime, images[i].buffer);
          attachments.push({
            attachmentId: crypto.randomUUID(),
            groupId,
            type: "image" as const,
            order: i,
            blobId,
          });
        }
        const mediaGroup: MediaGroup = {
          groupId,
          messageId: localMessageId,
          groupType: "image",
          layoutSeed: Math.floor(Math.random() * 100000),
          createdAt: Number(message.create_time_ms) || Date.now(),
          attachments,
        };
        this.store.addMediaGroup(mediaGroup);
        const userMessage: Message = {
          id: localMessageId,
          roomId,
          characterId: roomId,
          senderId: "user",
          role: "user",
          kind: "media_group",
          messageType: "media_group",
          content: text || "[图片]",
          mediaGroupId: groupId,
          wechatMessageId: messageId,
          createdAt: Number(message.create_time_ms) || Date.now(),
        };
        await this.engine.processIncomingMessage(userMessage, send);
      } else if (text.trim()) {
        await this.engine.processIncomingText(text.trim(), send, { wechatMessageId: messageId });
      }
    });
  }
}
