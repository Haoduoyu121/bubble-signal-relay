import crypto from "node:crypto";
import type { Card, CardGroup, CharacterSettings } from "../types.js";
import type { RelayStore } from "../db.js";

export interface SpliceSegment {
  text: string;
  sourceCardId?: string;
  sourceType: "character_splice" | "library_text" | "user_card" | "character_text";
  ownerId?: string;
}

export interface SpliceSnapshot {
  segments: SpliceSegment[];
  assembled: string;
  joiner: string;
  mode: "free" | "shuffle" | "ordered";
  learnedSegmentIds?: string[];
  createdAt: number;
}

export type SpliceConfig = {
  allowSpliceFromUserCards: boolean;
  sourceMode: "cards" | "splice" | "both";
  allowSpliceLearn: boolean;
  spliceLearnProbability: number;
  minSegments: number;
  maxSegments: number;
  modes: ("free" | "shuffle" | "ordered")[];
  joiner: string;
};

const LEARN_GROUP_NAME = "拼字素材";
const BLOB_LIKE_KINDS = new Set(["sticker", "image", "avatar"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isBlobIdLike(text: string): boolean {
  return UUID_RE.test((text || "").trim());
}

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function pickRandom<T>(items: T[]): T | undefined {
  return items.length ? items[Math.floor(Math.random() * items.length)] : undefined;
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function resolveSpliceConfig(settings?: Partial<CharacterSettings>): SpliceConfig {
  const minSegments = Math.max(2, Math.floor(settings?.spliceCardMinSegments ?? 3));
  const maxSegments = Math.max(minSegments, Math.floor(settings?.spliceCardMaxSegments ?? 6));
  const rawModes = settings?.spliceModes;
  const modes = Array.isArray(rawModes) && rawModes.length > 0
    ? rawModes.filter((mode): mode is "free" | "shuffle" | "ordered" => mode === "free" || mode === "shuffle" || mode === "ordered")
    : [];
  return {
    allowSpliceFromUserCards: settings?.allowSpliceFromUserCards === true,
    sourceMode: settings?.spliceSourceMode === "cards" || settings?.spliceSourceMode === "splice" ? settings.spliceSourceMode : "both",
    allowSpliceLearn: settings?.allowSpliceLearn !== false,
    spliceLearnProbability: Math.max(0, Math.min(1, Number(settings?.spliceLearnProbability ?? 0.3))),
    minSegments,
    maxSegments,
    modes: modes.length ? modes : ["free", "shuffle", "ordered"],
    joiner: settings?.spliceJoiner ? String(settings.spliceJoiner) : "，",
  };
}

function collectSegments(store: RelayStore, characterId: string, config: SpliceConfig): SpliceSegment[] {
  const groups = store.listGroups();
  const validGroups = new Map(groups.filter((group) => !group.disabled).map((group) => [group.id, group]));
  const out: SpliceSegment[] = [];
  for (const card of store.listCards()) {
    if (card.hidden || card.status === "deleted") continue;
    if (!validGroups.has(card.groupId)) continue;
    const ownerMatchesSelf = card.ownerType === "character" && card.ownerId === characterId;
    const isPublic = card.ownerType === "public";
    const isUserCard = card.ownerType === "user";
    if (config.sourceMode !== "cards" && card.kind === "splice" && (ownerMatchesSelf || isPublic)) {
      const text = String(card.content || "").trim();
      if (text && !isBlobIdLike(text)) {
        out.push({ text, sourceCardId: card.id, sourceType: ownerMatchesSelf ? "character_splice" : "library_text", ownerId: ownerMatchesSelf ? characterId : card.ownerId });
      }
      continue;
    }
    if (config.sourceMode !== "splice" && card.kind === "text" && (ownerMatchesSelf || isPublic)) {
      const text = String(card.content || "").trim();
      if (text && !isBlobIdLike(text)) {
        out.push({ text, sourceCardId: card.id, sourceType: ownerMatchesSelf ? "character_text" : "library_text", ownerId: ownerMatchesSelf ? characterId : card.ownerId });
      }
      continue;
    }
    if (isUserCard && config.allowSpliceFromUserCards) {
      if (BLOB_LIKE_KINDS.has(card.kind)) continue;
      const text = String(card.content || "").trim();
      if (text && !isBlobIdLike(text)) out.push({ text, sourceCardId: card.id, sourceType: "user_card", ownerId: card.ownerId });
    }
  }
  return out;
}

export function assembleSplice(segments: SpliceSegment[], mode: "free" | "shuffle" | "ordered", joinerStr: string) {
  let used = [...segments];
  if (mode === "free") used = shuffle(used);
  else if (mode === "shuffle" && used.length > 4) {
    const drop = randomInt(0, 1);
    if (drop > 0) {
      const indices = new Set<number>();
      while (indices.size < drop) indices.add(randomInt(0, used.length - 1));
      used = used.filter((_, index) => !indices.has(index));
    }
  }
  const joinerList = Array.from(joinerStr || "，").filter((char) => char.trim() !== "" || char === " ");
  let assembled = "";
  let lastJoiner = "";
  for (let i = 0; i < used.length; i += 1) {
    if (i === 0) {
      assembled = used[i].text;
    } else {
      const joiner = joinerList.length ? (pickRandom(joinerList) || "") : "";
      assembled += joiner + used[i].text;
      lastJoiner = joiner;
    }
  }
  return { assembled, joiner: lastJoiner, usedSegments: used };
}

function ensureLearnGroup(store: RelayStore, characterId: string): CardGroup {
  const existing = store.listGroups().find(
    (group) => group.ownerType === "character" && group.ownerId === characterId && group.name === LEARN_GROUP_NAME && group.kind === "splice" && !group.disabled
  );
  if (existing) return existing;
  const group: CardGroup = {
    id: `splice-learn-${characterId}`,
    ownerType: "character",
    ownerId: characterId,
    name: LEARN_GROUP_NAME,
    kind: "splice",
    disabled: false,
    order: 0,
  };
  store.upsertGroup(group);
  return group;
}

function maybeLearnSegments(store: RelayStore, characterId: string, segments: SpliceSegment[], settings?: Partial<CharacterSettings>): string[] {
  const config = resolveSpliceConfig(settings);
  if (!config.allowSpliceLearn || segments.length === 0) return [];
  const candidates = segments.filter((segment) => segment.text.trim() && !isBlobIdLike(segment.text));
  if (!candidates.length) return [];
  const group = ensureLearnGroup(store, characterId);
  const existing = new Set(
    store.listCards().filter((card) => card.groupId === group.id).map((card) => String(card.content || "").trim())
  );
  const created: string[] = [];
  for (const segment of candidates) {
    if (Math.random() > config.spliceLearnProbability) continue;
    const text = segment.text.trim();
    if (!text || existing.has(text)) continue;
    const card: Card = {
      id: `splice-${crypto.randomUUID()}`,
      groupId: group.id,
      ownerType: "character",
      ownerId: characterId,
      kind: "splice",
      content: text,
      hidden: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.upsertCard(card);
    existing.add(text);
    created.push(card.id);
  }
  return created;
}

export function runSplice(store: RelayStore, characterId: string, settings?: Partial<CharacterSettings>): SpliceSnapshot | null {
  const config = resolveSpliceConfig(settings);
  const allSegments = collectSegments(store, characterId, config);
  if (allSegments.length < config.minSegments) return null;
  const targetCount = Math.min(allSegments.length, randomInt(config.minSegments, config.maxSegments));
  const mode = pickRandom(config.modes) || "free";
  let picked: SpliceSegment[];
  if (mode === "ordered") {
    if (allSegments.length <= targetCount) {
      picked = [...allSegments];
    } else {
      const start = randomInt(0, allSegments.length - targetCount);
      picked = allSegments.slice(start, start + targetCount);
    }
  } else {
    picked = shuffle(allSegments).slice(0, targetCount);
  }
  const { assembled, joiner, usedSegments } = assembleSplice(picked, mode, config.joiner);
  if (!assembled.trim()) return null;
  const learnedSegmentIds = maybeLearnSegments(store, characterId, usedSegments, settings);
  return {
    segments: usedSegments,
    assembled,
    joiner,
    mode,
    learnedSegmentIds: learnedSegmentIds.length ? learnedSegmentIds : undefined,
    createdAt: Date.now(),
  };
}
