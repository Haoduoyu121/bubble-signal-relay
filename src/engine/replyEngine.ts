import crypto from "node:crypto";
import type { Card, CharacterSettings, MediaGroup, Message } from "../types.js";
import type { RelayStore } from "../db.js";
import { isCardSendableAt } from "./cardSendTime.js";
import { normalizeTtsConfig, synthesizeTts, type TtsConfig } from "../tts.js";
import { runSplice } from "./spliceEngine.js";
import {
  deriveRoleSignalActivity,
  getRoleSignalState,
  normalizeRoleSignalIntensity,
  ROLE_SIGNAL_INTENSITY_LABELS,
} from "./roleSignal.js";

const DEFAULT_REPLY_WEIGHTS = { text: 3, sticker: 2, image: 1, emoji: 2, pat: 1 };
const DEFAULT_READ_NO_REPLY_NOTICE_TEXTS = [
  "看了一眼，没有回复",
  "这次不想理你",
  "想晚点再回你",
  "假装没看见",
];
const DEFAULT_FALLBACK_REPLIES = [
  "在吗？",
  "怎么不理我？",
  "分享一首歌给你。",
  "今天天气真好。",
  "记得吃饭。",
];
const MEDIA_GROUP_CHANCE = 0.2;
const ROLE_SIGNAL_INTENSITIES = ["light", "medium", "strong"] as const;

export interface ReplyEngineOptions {
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface ProcessedReplyResult {
  messages: Message[];
  userMessage: Message;
}

function uid() {
  return crypto.randomUUID();
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function randomInt(random: () => number, min: number, max: number) {
  const low = Math.ceil(Math.min(min, max));
  const high = Math.floor(Math.max(min, max));
  return low + Math.floor(random() * (high - low + 1));
}

function pick<T>(random: () => number, list: T[]): T | null {
  if (!list.length) return null;
  return list[Math.floor(random() * list.length)] || null;
}

const REPHRASE_END_PUNCTUATION = /[\u3002\uFF01\uFF1F\uFF0C\u3001\uFF1B;~\uFF5E\n\r]+$/;
const REPHRASE_CLAUSE_SPLIT = /[\u3002\uFF01\uFF1F\uFF0C\u3001\uFF1B;~\uFF5E\n\r]+/;
const REPHRASE_ELLIPSIS = ["...", "\u2026", "\u2026\u2026"];
const REPHRASE_SUFFIXES = ["\u3002", "\uFF1F", "\uFF01", "\u2026", ""];
const RESEND_PHRASES = [
  "这句我没太看懂，你重新说一遍？",
  "你刚才那句话我没接住，再说一次？",
  "等等，这句我想确认一下，你重新说？",
  "我好像理解偏了，你重新说一遍好不好？",
];;

function pickWithRandom<T>(random: () => number, items: T[]): T {
  return items[Math.floor(random() * items.length)] || items[0];
}

function buildRephraseText(raw: string, punctuationProbability: number, random: () => number): string | null {
  const source = String(raw || "").replace(/\s+/g, " ").trim().replace(REPHRASE_END_PUNCTUATION, "").trim();
  if (!source) return null;
  const clauses = source.split(REPHRASE_CLAUSE_SPLIT).map((part) => part.trim()).filter(Boolean);
  let text = clauses.length > 0 ? clauses[clauses.length - 1] : source;
  text = text.replace(REPHRASE_END_PUNCTUATION, "").trim();
  if (text.length > 6 && random() < 0.35) {
    text = text.slice(1 + Math.floor(random() * Math.min(6, Math.floor(text.length * 0.25))));
  }
  if (!text) text = clauses[0] || source;
  if (!text) return null;
  const prefix = text.length >= 5 && random() < 0.45 ? pickWithRandom(random, REPHRASE_ELLIPSIS) : "";
  const suffix = random() < Math.max(0, Math.min(1, punctuationProbability))
    ? pickWithRandom(random, REPHRASE_SUFFIXES)
    : "";
  const result = `${prefix}${text}${suffix}`.trim();
  return result || null;
}

function messageCardSnapshot(card: Card) {
  return {
    kind: card.kind,
    content: card.content,
    ownerType: card.ownerType,
    ownerId: card.ownerId,
    imageBlobId: card.imageBlobId || (["image", "sticker", "avatar"].includes(card.kind) ? card.content : undefined),
    cardId: card.id,
    color: (card as any).color,
    ttsEnabled: card.ttsEnabled,
    allowTranslate: card.allowTranslate,
  };
}

export class ReplyEngine {
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly store: RelayStore, options: ReplyEngineOptions = {}) {
    this.random = options.random || Math.random;
    this.sleep = options.sleep || defaultSleep;
    this.now = options.now || Date.now;
  }

  getRoleSignal(): { state: any; activity: any; settings: CharacterSettings } {
    const character = this.store.getCharacter();
    const settings = this.store.getSettings();
    const messages = this.store.getRecentMessages(200);
    const activity = deriveRoleSignalActivity(messages, this.now());
    const state = character ? getRoleSignalState(character.id, this.now(), activity) : null;
    return { state, activity, settings };
  }

  private mediaBlobId(card: Card): string | null {
    const id = card.imageBlobId || card.content;
    if (!id) return null;
    return this.store.getBlobPath(id) ? id : null;
  }

  private canSendCard(card: Card, groupDisabledIds: Set<string>, at: Date): boolean {
    if (card.hidden || card.status === "deleted") return false;
    if (["mood", "tarot", "lenormand", "avatar"].includes(card.kind)) return false;
    if (!card.content && !card.imageBlobId) return false;
    if (groupDisabledIds.has(card.groupId)) return false;
    if (card.kind === "sticker" || card.kind === "image") {
      if (!this.mediaBlobId(card)) return false;
    }
    return isCardSendableAt(card, at);
  }

  private drawWeightedCard(weights: Record<string, number>): Card | null {
    const groups = this.store.listGroups();
    const disabledGroupIds = new Set(groups.filter((group) => group.disabled).map((group) => group.id));
    const groupIds = new Set(groups.map((group) => group.id));
    const cards = this.store.listCards().filter((card) => groupIds.has(card.groupId));
    const available = cards.filter((card) => {
      const weight = weights[card.kind] ?? 0;
      return weight > 0 && this.canSendCard(card, disabledGroupIds, new Date(this.now()));
    });
    if (!available.length) return null;

    const availableTypes = Object.keys(weights).filter(
      (kind) => weights[kind] > 0 && available.some((card) => card.kind === kind)
    );
    const totalWeight = availableTypes.reduce((sum, kind) => sum + weights[kind], 0);
    if (totalWeight <= 0) return null;
    let roll = this.random() * totalWeight;
    let selectedType = availableTypes[0];
    for (const kind of availableTypes) {
      roll -= weights[kind];
      if (roll <= 0) {
        selectedType = kind;
        break;
      }
    }
    return pick(this.random, available.filter((card) => card.kind === selectedType));
  }

  private drawRandomMediaCards(count: number): Card[] {
    const groups = this.store.listGroups();
    const disabled = new Set(groups.filter((group) => group.disabled).map((group) => group.id));
    const groupIds = new Set(groups.map((group) => group.id));
    const cards = this.store.listCards().filter(
      (card) =>
        groupIds.has(card.groupId) &&
        (card.kind === "sticker" || card.kind === "image") &&
        this.canSendCard(card, disabled, new Date(this.now())) &&
        this.mediaBlobId(card)
    );
    const shuffled = [...cards];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, Math.max(0, count));
  }

  private rollReadNoReply(settings: CharacterSettings): boolean {
    if (settings.allowReadNoReply !== true) return false;
    const min = Math.max(0, Math.min(1, Number(settings.readNoReplyProbabilityMin ?? 0.1)));
    const max = Math.max(min, Math.min(1, Number(settings.readNoReplyProbabilityMax ?? 0.3)));
    return this.random() < min + this.random() * (max - min);
  }

  private async applyReadNoReply(settings: CharacterSettings, characterId: string, send?: (message: Message) => void | Promise<void>) {
    if ((settings.readNoReplyMode ?? "notice") === "silent") return;
    const texts = Array.isArray(settings.readNoReplyNoticeTexts) && settings.readNoReplyNoticeTexts.length
      ? settings.readNoReplyNoticeTexts
      : DEFAULT_READ_NO_REPLY_NOTICE_TEXTS;
    const content = pick(this.random, texts as string[]) || DEFAULT_READ_NO_REPLY_NOTICE_TEXTS[0];
    const message: Message = {
      id: uid(),
      roomId: characterId,
      characterId,
      senderId: characterId,
      role: "system",
      kind: "system_notice",
      content,
      createdAt: this.now(),
    };
    this.store.insertMessage(message);
    this.store.addMirrorEvent("message.created", { message });
    await send?.(message);
  }

  private markCardUsed(card: Card) {
    this.store.updateCard(card.id, {
      useCount: (card.useCount || 0) + 1,
      lastUsedAt: this.now(),
    } as Partial<Card>);
  }

  private createMediaMessage(cards: Card[], characterId: string): { message: Message; mediaGroup: MediaGroup } {
    const messageId = uid();
    const groupId = uid();
    const attachments = cards.map((card, index) => ({
      attachmentId: uid(),
      groupId,
      type: "image" as const,
      order: index,
      blobId: this.mediaBlobId(card) || undefined,
      cardSnapshot: messageCardSnapshot(card),
    }));
    const mediaGroup: MediaGroup = {
      groupId,
      messageId,
      groupType: "image",
      layoutSeed: Math.floor(this.random() * 100000),
      createdAt: this.now(),
      attachments,
    };
    const first = cards[0];
    const message: Message = {
      id: messageId,
      roomId: characterId,
      characterId,
      senderId: characterId,
      role: "character",
      kind: "media_group",
      messageType: "media_group",
      content: "[图片]",
      mediaGroupId: groupId,
      cardId: first?.id,
      cardSnapshot: first ? messageCardSnapshot(first) : undefined,
      createdAt: this.now(),
    };
    this.store.addMediaGroup(mediaGroup);
    return { message, mediaGroup };
  }

  private async maybeAttachTts(message: Message, settings: CharacterSettings, ttsCount: number, maxCount: number): Promise<Message> {
    if (message.role !== "character" || !message.content || message.kind === "media_group" || message.kind === "audio") return message;
    const config = normalizeTtsConfig(this.store.getMeta<TtsConfig>("tts.config"));
    if (!config.enabled) return message;
    const override = settings.ttsAutoTTSOverride;
    if (override === "off") return message;
    const autoTts = override === "on" ? true : config.autoTts;
    if (!autoTts || ttsCount >= maxCount) return message;
    const probability = Number(settings.ttsAutoTTSProbabilityOverride ?? config.autoTtsProbability ?? 0.2);
    if (this.random() > Math.max(0, Math.min(1, probability))) return message;
    try {
      const audio = await synthesizeTts(config, message.content);
      const blobId = `tts-${uid()}.${audio.extension}`;
      this.store.addBlobBuffer(blobId, audio.mime, audio.buffer);
      return {
        ...message,
        kind: "audio",
        audioBlobId: blobId,
        audioText: message.content,
        audioGenerationMode: "original",
      };
    } catch (error: any) {
      console.warn("[tts] 生成失败，退回文字:", error?.message || error);
      return message;
    }
  }

  private createTextMessage(card: Card | null, characterId: string, content: string): Message {
    return {
      id: uid(),
      roomId: characterId,
      characterId,
      senderId: characterId,
      role: "character",
      kind: card ? (card.kind === "text" ? "text" : card.kind) : "text",
      content,
      cardId: card?.id,
      cardSnapshot: card ? messageCardSnapshot(card) : undefined,
      createdAt: this.now(),
    };
  }

  private async maybeAutoAdjustRoleSignal(characterId: string) {
    const settings = this.store.getSettings();
    if (!settings || settings.roleSignalAutoAdjust === false) return;
    const cooldown = Number(settings.roleSignalAutoAdjustCooldownMs ?? 30 * 60 * 1000);
    if (settings.roleSignalLastAutoAt && this.now() - Number(settings.roleSignalLastAutoAt) < cooldown) return;
    const probability = Math.max(0, Math.min(1, Number(settings.roleSignalAutoAdjustProbability ?? 0.12)));
    if (this.random() > probability) return;

    const current = normalizeRoleSignalIntensity(settings.roleSignalIntensity);
    const choices = ROLE_SIGNAL_INTENSITIES.filter((item) => item !== current);
    const next = choices[Math.floor(this.random() * choices.length)] || "medium";
    const nextSettings = {
      ...settings,
      roleSignalIntensity: next,
      roleSignalLastAutoAt: this.now(),
    };
    this.store.setMeta("settings", nextSettings);
    this.store.addMirrorEvent("character.updated", {
      character: this.store.getCharacter(),
      settings: nextSettings,
    });
    const notice: Message = {
      id: uid(),
      roomId: characterId,
      characterId,
      senderId: characterId,
      role: "system",
      kind: "system_notice",
      content: `系统提示：角色的角色视角失真强度调整为「${ROLE_SIGNAL_INTENSITY_LABELS[next]}」。`,
      createdAt: this.now(),
    };
    this.store.insertMessage(notice);
    this.store.addMirrorEvent("message.created", { message: notice });
  }

  private maybeQuote(userMessage: Message, settings: CharacterSettings): { replyToId?: string; wechatRefMsg?: Record<string, any> } {
    const probability = Math.max(0, Math.min(1, Number(settings.quoteProbability ?? 0.3)));
    if (this.random() >= probability) return {};
    const text = String(userMessage.content || "").trim();
    const wechatMessageId = String(userMessage.wechatMessageId || "").trim();
    if (!text || !wechatMessageId || text.startsWith("[")) return {};
    return {
      replyToId: userMessage.id,
      wechatRefMsg: {
        title: "引用了一条消息",
        message_item: {
          type: 1,
          msg_id: wechatMessageId,
          text_item: { text: text.slice(0, 300) },
        },
      },
    };
  }

  private async maybeRephrase(userMessage: Message, characterId: string, settings: CharacterSettings, send?: (message: Message) => void | Promise<void>) {
    if (settings.allowRephrase !== true) return;
    const source = String(userMessage.content || "").trim();
    if (!source || source.startsWith("[")) return;
    const probability = Math.max(0, Math.min(1, Number(settings.rephraseProbability ?? 0.15)));
    if (this.random() >= probability) return;
    const content = buildRephraseText(source, Number(settings.rephrasePunctuationProbability ?? 0.5), this.random);
    if (!content) return;
    const message: Message = {
      id: uid(),
      roomId: characterId,
      characterId,
      senderId: characterId,
      role: "character",
      kind: "text",
      content,
      rephraseSnapshot: {
        sourceMessageId: userMessage.id,
        sourceText: source,
      },
      createdAt: this.now(),
    };
    this.store.insertMessage(message);
    this.store.addMirrorEvent("message.created", { message });
    await send?.(message);
  }

  private async maybeRequestResend(userMessage: Message, characterId: string, settings: CharacterSettings, send?: (message: Message) => void | Promise<void>): Promise<boolean> {
    if (settings.allowCharacterRequestResend === false) return false;
    const source = String(userMessage.content || "").trim();
    if (!source || source.startsWith("[")) return false;
    const probability = Math.max(0, Math.min(1, Number(settings.requestResendProbability ?? 0.08)));
    if (this.random() >= probability) return false;
    const message: Message = {
      id: uid(),
      roomId: characterId,
      characterId,
      senderId: characterId,
      role: "character",
      kind: "text",
      content: pickWithRandom(this.random, RESEND_PHRASES),
      replyToId: userMessage.id,
      resendRequestSnapshot: {
        sourceMessageId: userMessage.id,
        sourceText: source,
      },
      createdAt: this.now(),
    };
    this.store.insertMessage(message);
    this.store.addMirrorEvent("message.created", { message });
    await send?.(message);
    return true;
  }

  async processIncomingText(
    text: string,
    send?: (message: Message) => void | Promise<void>,
    meta?: { wechatMessageId?: string }
  ): Promise<ProcessedReplyResult> {
    const character = this.store.getCharacter();
    if (!character) throw new Error("尚未导入角色。");
    const userMessage: Message = {
      id: uid(),
      roomId: character.id,
      characterId: character.id,
      senderId: "user",
      role: "user",
      kind: "text",
      content: text,
      wechatMessageId: meta?.wechatMessageId,
      createdAt: this.now(),
    };
    return this.processIncomingMessage(userMessage, send);
  }

  async processIncomingMessage(
    userMessage: Message,
    send?: (message: Message) => void | Promise<void>
  ): Promise<ProcessedReplyResult> {
    const character = this.store.getCharacter();
    if (!character) throw new Error("尚未导入角色。");
    const characterId = userMessage.characterId || userMessage.roomId || character.id;
    if (this.store.insertMessage(userMessage)) {
      this.store.addMirrorEvent("message.created", { message: userMessage });
    }

    const settings = this.store.getSettings();
    if (this.rollReadNoReply(settings)) {
      await this.applyReadNoReply(settings, characterId, send);
      await this.maybeAutoAdjustRoleSignal(characterId);
      return { messages: [], userMessage };
    }

    const delayMin = Math.max(0, Number(settings.replyDelayMin ?? 2000));
    const delayMax = Math.max(delayMin, Number(settings.replyDelayMax ?? 5000));
    const delay = delayMin + this.random() * (delayMax - delayMin);
    await this.sleep(delay);

    await this.maybeRephrase(userMessage, characterId, settings, send);
    if (await this.maybeRequestResend(userMessage, characterId, settings, send)) {
      await this.maybeAutoAdjustRoleSignal(characterId);
      return { messages: [], userMessage };
    }

    const replies: Message[] = [];
    if (settings.allowSpliceCard === true && this.random() < Number(settings.spliceCardProbability ?? 0.1)) {
      const snapshot = runSplice(this.store, characterId, settings);
      if (snapshot) {
        const message: Message = {
          id: uid(),
          roomId: characterId,
          characterId,
          senderId: characterId,
          role: "character",
          kind: "splice_card",
          content: snapshot.assembled,
          spliceSnapshot: snapshot,
          createdAt: this.now(),
        };
        this.store.insertMessage(message);
        this.store.addMirrorEvent("message.created", { message });
        if (snapshot.learnedSegmentIds?.length) {
          this.store.addMirrorEvent("cards.updated", { groups: this.store.listGroups(), cards: this.store.listCards() });
        }
        replies.push(message);
        await send?.(message);
      }
    }

    const minReplies = Math.max(1, Number(settings.minRepliesPerTurn ?? 1));
    const maxReplies = Math.max(minReplies, Number(settings.maxRepliesPerTurn ?? 2));
    const targetCount = randomInt(this.random, minReplies, maxReplies);
    const weights = { ...DEFAULT_REPLY_WEIGHTS, ...(settings.cardTypeWeights || {}) } as Record<string, number>;
    const ttsConfig = normalizeTtsConfig(this.store.getMeta<TtsConfig>("tts.config"));
    const ttsMaxCount = Math.max(0, Number(settings.ttsAutoTTSMaxCountOverride ?? ttsConfig.autoTtsMaxCount ?? 1));
    let ttsCount = 0;

    for (let i = 0; i < targetCount; i += 1) {
      const quote = i === 0 ? this.maybeQuote(userMessage, settings) : {};
      if (i > 0) await this.sleep(500 + this.random() * 2000);

      if (this.random() < MEDIA_GROUP_CHANCE) {
        const minCount = Math.max(1, Number(settings.minStickerCardsPerMessage ?? 1));
        const maxCount = Math.max(minCount, Number(settings.maxStickerCardsPerMessage ?? 3));
        const count = randomInt(this.random, Math.max(2, minCount), Math.max(2, maxCount));
        const mediaCards = this.drawRandomMediaCards(count);
        if (mediaCards.length >= 2) {
          const { message } = this.createMediaMessage(mediaCards, characterId);
          Object.assign(message, quote);
          this.store.insertMessage(message);
          this.store.addMirrorEvent("message.created", { message });
          mediaCards.forEach((card) => this.markCardUsed(card));
          replies.push(message);
          await send?.(message);
          continue;
        }
      }

      const card = this.drawWeightedCard(weights);
      if (card && (card.kind === "sticker" || card.kind === "image")) {
        const { message } = this.createMediaMessage([card], characterId);
        Object.assign(message, quote);
        this.store.insertMessage(message);
        this.store.addMirrorEvent("message.created", { message });
        this.markCardUsed(card);
        replies.push(message);
        await send?.(message);
        continue;
      }

      const fallbackPool = Array.isArray(settings.fallbackReplyTexts) && settings.fallbackReplyTexts.length
        ? settings.fallbackReplyTexts
        : DEFAULT_FALLBACK_REPLIES;
      const content = card ? card.content : (pick(this.random, fallbackPool as string[]) || DEFAULT_FALLBACK_REPLIES[0]);
      let message = this.createTextMessage(card, characterId, content);
      Object.assign(message, quote);
      const withTts = await this.maybeAttachTts(message, settings, ttsCount, ttsMaxCount);
      if (withTts.audioBlobId) ttsCount += 1;
      message = withTts;
      this.store.insertMessage(message);
      this.store.addMirrorEvent("message.created", { message });
      if (card) this.markCardUsed(card);
      replies.push(message);
      await send?.(message);
    }

    await this.maybeAutoAdjustRoleSignal(characterId);
    return { messages: replies, userMessage };
  }
}
