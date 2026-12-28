import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { RelayStore } from "./db.js";
import { ReplyEngine } from "./engine/replyEngine.js";
import { analyzePackage, importPackageIntoStore } from "./importer.js";
import { WeChatILinkClient } from "./wechat/ilink.js";
import { WeChatRuntime } from "./wechat/runtime.js";
import type { Card, Character, CharacterSettings, Message, SetupPackage } from "./types.js";
import { normalizeTtsConfig, synthesizeTts, type TtsConfig } from "./tts.js";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const SETUP_TOKEN = (process.env.SETUP_TOKEN || "").trim();

const store = new RelayStore(DATA_DIR);
const engine = new ReplyEngine(store);
const wechatClient = new WeChatILinkClient();
const wechatRuntime = new WeChatRuntime(store, engine, wechatClient);

type Handler = (req: Request, res: Response, next: NextFunction) => any;
const wrap = (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function verifyPassword(password: string): boolean {
  const auth = store.getMeta<{ salt: string; hash: string }>("admin.auth");
  if (!auth) return false;
  const candidate = Buffer.from(hashPassword(password, auth.salt), "hex");
  const expected = Buffer.from(auth.hash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function issueAdminToken(): string {
  const token = crypto.randomBytes(32).toString("base64url");
  store.setMeta("admin.token", token);
  return token;
}

function requestToken(req: Request): string {
  const raw = req.headers.authorization || "";
  if (raw.toLowerCase().startsWith("bearer ")) return raw.slice(7).trim();
  return String(req.headers["x-admin-token"] || "").trim();
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const expected = store.getMeta<string>("admin.token");
  const actual = requestToken(req);
  if (!expected || !actual || actual !== expected) {
    res.status(401).json({ error: "未授权：请先在初始化向导中登录。" });
    return;
  }
  next();
}

function mirrorTokenFromRequest(req: Request): string {
  return String(req.headers["x-mirror-token"] || req.query.token || "").trim();
}

function requireMirror(req: Request, res: Response, next: NextFunction) {
  const expected = store.getMeta<string>("mirrorToken");
  if (!expected || mirrorTokenFromRequest(req) !== expected) {
    res.status(401).json({ error: "未授权：镜像配对码不正确。" });
    return;
  }
  next();
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "250mb" }));

// The local Bubble Signal web app may run on a different origin. Pairing token auth is still required.
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Token, X-Mirror-Token, X-Setup-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.static(path.resolve(process.cwd(), "public")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, name: "bubble-signal-relay", version: 1 });
});

app.get("/api/setup/status", (_req, res) => {
  res.json({
    initialized: !!store.getMeta("admin.auth"),
    hasCharacter: !!store.getCharacter(),
    hasWeChat: !!store.getWeChatAccount(),
    setupTokenRequired: !!SETUP_TOKEN,
    wechat: wechatRuntime.getStatus(),
  });
});

app.post("/api/setup/init", wrap(async (req, res) => {
  if (store.getMeta("admin.auth")) {
    res.status(409).json({ error: "实例已经初始化过，请直接登录。" });
    return;
  }
  const setupToken = String(req.headers["x-setup-token"] || req.body?.setupToken || "").trim();
  if (SETUP_TOKEN && setupToken !== SETUP_TOKEN) {
    res.status(403).json({ error: "初始化口令不正确。" });
    return;
  }
  const password = String(req.body?.password || "");
  if (password.length < 8) {
    res.status(400).json({ error: "管理密码至少需要 8 位。" });
    return;
  }
  const salt = crypto.randomBytes(16).toString("hex");
  store.setMeta("admin.auth", { salt, hash: hashPassword(password, salt) });
  const adminToken = issueAdminToken();
  const mirrorToken = crypto.randomBytes(24).toString("base64url");
  store.setMeta("mirrorToken", mirrorToken);
  res.json({ ok: true, adminToken, mirrorToken });
}));

app.post("/api/setup/login", wrap(async (req, res) => {
  const password = String(req.body?.password || "");
  if (!verifyPassword(password)) {
    res.status(401).json({ error: "管理密码不正确。" });
    return;
  }
  res.json({ ok: true, adminToken: issueAdminToken() });
}));

app.get("/api/admin/status", requireAdmin, (_req, res) => {
  const character = store.getCharacter();
  const cards = store.listCards();
  const groups = store.listGroups();
  res.json({
    ok: true,
    character: character ? { id: character.id, name: character.name, remark: character.remark, avatarBlobId: character.avatarBlobId } : null,
    cardCount: cards.length,
    groupCount: groups.length,
    messageCount: store.listMessages().length,
    mirrorToken: store.getMeta<string>("mirrorToken"),
    wechat: wechatRuntime.getStatus(),
    roleSignal: engine.getRoleSignal().state,
  });
});

app.get("/api/admin/messages", requireAdmin, (req, res) => {
  const limit = Math.max(1, Math.min(2000, Number(req.query.limit || 200)));
  res.json({ ok: true, messages: store.listMessages(limit) });
});

app.post("/api/admin/import", requireAdmin, wrap(async (req, res) => {
  const body = req.body || {};
  const pkg = (body.package || body) as SetupPackage;
  const characterId = String(body.characterId || "").trim();
  if (!characterId) {
    res.status(400).json({ error: "缺少 characterId。" });
    return;
  }
  const result = importPackageIntoStore(store, pkg, characterId, {
    includePublic: body.includePublic !== false,
  });
  res.json({ ok: true, ...result });
}));

app.post("/api/admin/characters/analyze", requireAdmin, (req, res) => {
  try {
    res.json({ ok: true, ...analyzePackage((req.body?.package || req.body) as SetupPackage) });
  } catch (error: any) {
    res.status(400).json({ error: String(error?.message || error) });
  }
});

app.put("/api/admin/character", requireAdmin, wrap(async (req, res) => {
  const existing = store.getCharacter();
  if (!existing) {
    res.status(400).json({ error: "尚未导入角色。" });
    return;
  }
  const characterPatch = (req.body?.character || {}) as Partial<Character>;
  const settingsPatch = (req.body?.settings || {}) as Partial<CharacterSettings>;
  const character = { ...existing, ...characterPatch, id: existing.id } as Character;
  const settings = { ...store.getSettings(), ...settingsPatch, characterId: existing.id } as CharacterSettings;
  store.saveCharacterSettings(character, settings);
  store.addMirrorEvent("character.updated", { character, settings });
  res.json({ ok: true, character, settings });
}));

app.get("/api/admin/cards", requireAdmin, (_req, res) => {
  res.json({ ok: true, groups: store.listGroups(), cards: store.listCards() });
});

app.put("/api/admin/cards/:id", requireAdmin, wrap(async (req, res) => {
  const card = store.updateCard(String(req.params.id), req.body || {});
  if (!card) {
    res.status(404).json({ error: "字卡不存在。" });
    return;
  }
  store.addMirrorEvent("cards.updated", { groups: store.listGroups(), cards: store.listCards() });
  res.json({ ok: true, card });
}));

app.post("/api/admin/cards", requireAdmin, wrap(async (req, res) => {
  const input = req.body || {};
  if (!input.groupId || !input.kind || !input.content) {
    res.status(400).json({ error: "缺少 groupId / kind / content。" });
    return;
  }
  const card: Card = {
    ...input,
    id: input.id || crypto.randomUUID(),
    groupId: String(input.groupId),
    kind: input.kind,
    content: String(input.content),
    ownerType: input.ownerType || "character",
    ownerId: input.ownerId || store.getSelectedCharacterId() || undefined,
    createdAt: input.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  store.upsertCard(card);
  store.addMirrorEvent("cards.updated", { groups: store.listGroups(), cards: store.listCards() });
  res.json({ ok: true, card });
}));

app.delete("/api/admin/cards/:id", requireAdmin, (req, res) => {
  if (!store.deleteCard(String(req.params.id))) {
    res.status(404).json({ error: "字卡不存在。" });
    return;
  }
  store.addMirrorEvent("cards.updated", { groups: store.listGroups(), cards: store.listCards() });
  res.json({ ok: true });
});

app.get("/api/admin/tts", requireAdmin, (_req, res) => {
  const config = normalizeTtsConfig(store.getMeta<TtsConfig>("tts.config"));
  res.json({
    ok: true,
    config: {
      ...config,
      apiKey: config.apiKey ? "***" : "",
      apiKeyConfigured: !!config.apiKey,
    },
  });
});

app.put("/api/admin/tts", requireAdmin, wrap(async (req, res) => {
  const existing = normalizeTtsConfig(store.getMeta<TtsConfig>("tts.config"));
  const input = req.body || {};
  const incomingKey = input.apiKey === undefined ? existing.apiKey : String(input.apiKey || "").trim();
  const next = normalizeTtsConfig({
    ...existing,
    ...input,
    apiKey: incomingKey === "***" ? existing.apiKey : incomingKey,
  });
  store.setMeta("tts.config", next);
  res.json({
    ok: true,
    config: {
      ...next,
      apiKey: next.apiKey ? "***" : "",
      apiKeyConfigured: !!next.apiKey,
    },
  });
}));

app.post("/api/admin/tts/test", requireAdmin, wrap(async (req, res) => {
  const config = normalizeTtsConfig(store.getMeta<TtsConfig>("tts.config"));
  const text = String(req.body?.text || "你好，这是泡泡信号的语音测试。").trim();
  const audio = await synthesizeTts(config, text);
  res.json({ ok: true, mime: audio.mime, extension: audio.extension, bytes: audio.buffer.length });
}));

app.post("/api/admin/wechat/qr", requireAdmin, wrap(async (_req, res) => {
  const session = await wechatClient.createLoginSession();
  res.json({ ok: true, ...session });
}));

app.get("/api/admin/wechat/qr/:sessionKey", requireAdmin, wrap(async (req, res) => {
  const result = await wechatClient.pollLogin(String(req.params.sessionKey));
  if (result.connected && result.account) {
    store.setWeChatAccount({
      token: result.account.token,
      accountId: result.account.accountId,
      baseUrl: result.account.baseUrl || "https://ilinkai.weixin.qq.com",
      userId: result.account.userId,
    });
    await wechatRuntime.restart();
  }
  res.json({ ok: true, ...result });
}));

app.post("/api/admin/wechat/qr/:sessionKey/verify", requireAdmin, (req, res) => {
  wechatClient.setVerifyCode(String(req.params.sessionKey), String(req.body?.code || ""));
  res.json({ ok: true });
});

app.post("/api/admin/wechat/logout", requireAdmin, wrap(async (_req, res) => {
  await wechatRuntime.stop();
  store.setWeChatAccount(null);
  res.json({ ok: true });
}));

app.post("/api/admin/wechat/reconnect", requireAdmin, wrap(async (_req, res) => {
  await wechatRuntime.restart();
  res.json({ ok: true, status: wechatRuntime.getStatus() });
}));

app.post("/api/admin/test-reply", requireAdmin, wrap(async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) {
    res.status(400).json({ error: "缺少测试消息 text。" });
    return;
  }
  const result = await engine.processIncomingText(text);
  res.json({ ok: true, ...result });
}));

// Local Bubble Signal mirror API. The local app is read-only and pulls data from here.
app.get("/api/mirror/snapshot", requireMirror, (_req, res) => {
  res.json({ ok: true, ...store.getMirrorSnapshot() });
});

app.get("/api/mirror/events", requireMirror, (req, res) => {
  const after = Math.max(0, Number(req.query.after || 0));
  const limit = Math.max(1, Math.min(1000, Number(req.query.limit || 200)));
  res.json({ ok: true, events: store.listMirrorEvents(after, limit), latestSeq: store.getMirrorHeadSeq() });
});

app.get("/api/mirror/blob/:id", requireMirror, (req, res) => {
  const meta = store.getBlobMeta(String(req.params.id));
  const blobPath = store.getBlobPath(String(req.params.id));
  if (!meta || !blobPath) {
    res.status(404).json({ error: "媒体不存在。" });
    return;
  }
  res.setHeader("Content-Type", meta.mime || "application/octet-stream");
  res.setHeader("Cache-Control", "private, max-age=300");
  fs.createReadStream(blobPath).pipe(res);
});

app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error("[relay] unhandled error:", error);
  if (res.headersSent) return;
  res.status(500).json({ error: String(error?.message || "服务器内部错误") });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`[relay] Bubble Signal Relay listening on http://${HOST}:${PORT}`);
  console.log(`[relay] data dir: ${DATA_DIR}`);
  if (store.getWeChatAccount()) wechatRuntime.start();
  if (SETUP_TOKEN) console.log("[relay] SETUP_TOKEN is enabled for first-time initialization");
});

async function shutdown(signal: string) {
  console.log(`[relay] ${signal} received, shutting down...`);
  server.close();
  await wechatRuntime.stop().catch(() => undefined);
  store.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
