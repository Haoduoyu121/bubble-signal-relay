import type { Message } from "../types.js";

export const ROLE_SIGNAL_INTENSITY_LABELS: Record<string, string> = {
  light: "轻",
  medium: "中",
  strong: "强",
};

export function normalizeRoleSignalIntensity(value?: string | null): "light" | "medium" | "strong" {
  return value === "light" || value === "strong" ? value : "medium";
}

export interface RoleSignalActivity {
  lastUserMessageAt?: number;
  lastRoleMessageAt?: number;
  recentUserMessages?: number;
  recentMediaMessages?: number;
  hasLongRecentUserMessage?: boolean;
}

export interface RoleSignalState {
  strength: number;
  distance: number;
  sync: number;
  label: string;
  bars: number;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function isSignalMediaMessage(message: Message): boolean {
  if (message.kind === "media_group" || message.kind === "audio") return true;
  if (message.kind === "text_card" && message.cardSnapshot) {
    return ["sticker", "image", "avatar"].includes(String(message.cardSnapshot.kind || ""));
  }
  return false;
}

export function deriveRoleSignalActivity(messages: Message[], now = Date.now()): RoleSignalActivity {
  let lastUserMessageAt = 0;
  let lastRoleMessageAt = 0;
  let recentUserMessages = 0;
  let recentMediaMessages = 0;
  let hasLongRecentUserMessage = false;
  const recentWindow = 5 * 60 * 1000;
  for (const message of messages) {
    if (message.role === "user") {
      const createdAt = message.createdAt || 0;
      if (createdAt > lastUserMessageAt) lastUserMessageAt = createdAt;
      if (now - createdAt <= recentWindow) {
        recentUserMessages += 1;
        if (isSignalMediaMessage(message)) recentMediaMessages += 1;
        if ((message.content || "").length > 80) hasLongRecentUserMessage = true;
      }
    } else if (message.role === "character") {
      const createdAt = message.createdAt || 0;
      if (createdAt > lastRoleMessageAt) lastRoleMessageAt = createdAt;
    }
  }
  return {
    lastUserMessageAt: lastUserMessageAt || undefined,
    lastRoleMessageAt: lastRoleMessageAt || undefined,
    recentUserMessages,
    recentMediaMessages,
    hasLongRecentUserMessage,
  };
}

export function getRoleSignalState(
  characterId: string,
  now = Date.now(),
  activity?: RoleSignalActivity
): RoleSignalState {
  const hash = hashString(characterId || "role");
  const base = 42 + (hash % 42);
  const minutes = now / 60000;
  const phase = (hash % 360) / 57.2958;
  const wave = Math.sin(minutes / 7 + phase) * 6 + Math.sin(minutes / 17 + phase * 0.7) * 3;
  let activityDelta = 0;
  if (activity) {
    const lastActivity = Math.max(activity.lastUserMessageAt || 0, activity.lastRoleMessageAt || 0);
    if (lastActivity && now - lastActivity > 15 * 60 * 1000) {
      activityDelta -= Math.min(8, ((now - lastActivity - 15 * 60 * 1000) / (10 * 60 * 1000)) * 3);
    }
    if (activity.lastUserMessageAt) {
      const age = now - activity.lastUserMessageAt;
      if (age >= 0 && age < 60 * 1000) activityDelta -= 4 * (1 - age / (60 * 1000));
    }
    if (activity.lastRoleMessageAt) {
      const age = now - activity.lastRoleMessageAt;
      if (age >= 0 && age < 2 * 60 * 1000) activityDelta += 4 * (1 - age / (2 * 60 * 1000));
    }
    const recentUser = activity.recentUserMessages || 0;
    if (recentUser > 3) activityDelta -= Math.min(4, (recentUser - 3) * 1.2);
    if ((activity.recentMediaMessages || 0) > 0) activityDelta -= 1.5;
    if (activity.hasLongRecentUserMessage) activityDelta -= 1.5;
  }
  const strength = Math.max(30, Math.min(94, Math.round(base + wave + activityDelta)));
  const distance = Math.round(((100 - strength) / 23) * 10) / 10;
  const sync = Math.max(18, Math.min(96, Math.round(100 - (100 - strength) * 0.72)));
  const label = strength >= 72 ? "链路稳定" : strength >= 55 ? "信号微弱" : "信号不稳";
  return { strength, distance, sync, label, bars: Math.max(2, Math.min(5, Math.ceil(strength / 20))) };
}
