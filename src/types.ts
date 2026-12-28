export type CardKind =
  | "text"
  | "sticker"
  | "image"
  | "emoji"
  | "pat"
  | "avatar"
  | "mood"
  | "expression"
  | "question"
  | "tarot"
  | "lenormand"
  | "splice"
  | "note";

export type CardOwnerType = "user" | "character" | "public" | "pushed" | "memory";

export interface Character {
  id: string;
  name: string;
  remark?: string;
  avatarBlobId?: string;
  bio?: string;
  [key: string]: unknown;
}

export type CharacterSettings = Record<string, any> & {
  characterId?: string;
  roleSignalIntensity?: "light" | "medium" | "strong";
  roleSignalAutoAdjust?: boolean;
  roleSignalAutoAdjustProbability?: number;
  roleSignalAutoAdjustCooldownMs?: number;
  roleSignalLastAutoAt?: number;
};

export interface CardGroup {
  id: string;
  ownerType: CardOwnerType;
  ownerId?: string;
  name: string;
  kind: CardKind;
  color?: string;
  disabled?: boolean;
  order?: number;
  coverBlobId?: string;
  [key: string]: unknown;
}

export interface Card {
  id: string;
  groupId: string;
  ownerType: CardOwnerType;
  ownerId?: string;
  kind: CardKind;
  name?: string;
  content: string;
  hidden?: boolean;
  ttsEnabled?: boolean;
  allowTranslate?: boolean;
  imageBlobId?: string;
  ttsAudioBlobId?: string;
  status?: "active" | "archived" | "deleted";
  useCount?: number;
  lastUsedAt?: number;
  cardSendPeriods?: string[];
  cardSendStart?: string;
  cardSendEnd?: string;
  [key: string]: unknown;
}

export interface MediaAttachment {
  attachmentId: string;
  groupId: string;
  type: "image" | "card";
  order: number;
  width?: number;
  height?: number;
  blobId?: string;
  cardSnapshot?: Record<string, any>;
  [key: string]: unknown;
}

export interface MediaGroup {
  groupId: string;
  messageId: string;
  groupType: string;
  layoutSeed?: number;
  createdAt: number;
  attachments: MediaAttachment[];
  [key: string]: unknown;
}

export interface Message {
  id: string;
  roomId: string;
  characterId?: string;
  senderId?: string;
  role: "user" | "character" | "system";
  kind: string;
  messageType?: "text" | "media_group";
  content?: string;
  createdAt: number;
  cardId?: string;
  cardSnapshot?: Record<string, any>;
  imageBlobIds?: string[];
  mediaGroupId?: string;
  audioBlobId?: string;
  audioText?: string;
  audioGenerationMode?: "original" | "translated";
  replyToId?: string;
  wechatMessageId?: string;
  wechatRefMsg?: Record<string, any>;
  [key: string]: unknown;
}

export interface BlobRecord {
  id: string;
  type?: string;
  mime?: string;
  data?: string;
  [key: string]: unknown;
}

export interface WeChatAccount {
  accountId: string;
  token: string;
  baseUrl?: string;
  userId?: string;
  savedAt?: string;
}

export interface WeChatLoginSession {
  sessionKey: string;
  qrcode: string;
  qrcodeUrl: string;
  startedAt: number;
  currentBaseUrl: string;
  pendingVerifyCode?: string;
  status?: string;
  scanned?: boolean;
}

export interface WeChatInboundMessage {
  from_user_id?: string;
  context_token?: string;
  message_id?: string;
  create_time_ms?: number;
  item_list?: Array<Record<string, any>>;
  [key: string]: unknown;
}

export interface OutgoingReply {
  message: Message;
  imageBlobIds?: string[];
  delayMs?: number;
}

export interface SetupPackage {
  app?: string;
  version?: number;
  modules?: Record<string, any[]>;
  [key: string]: unknown;
}
