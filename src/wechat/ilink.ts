import crypto from "node:crypto";
import fs from "node:fs/promises";
import QRCode from "qrcode";
import type { WeChatAccount, WeChatLoginSession } from "../types.js";

export const ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const ILINK_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = 132106; // 2.4.10 encoded the same way as the official ClawBot plugin.
const CHANNEL_VERSION = "0.1.0";
const BOT_AGENT = "OpenClaw";

export const MessageItemType = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

export function parseWeixinApiJson(rawText: string): any {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;
    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;
    let key: string;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

function baseHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
}

function postHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...baseHeaders(),
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

function baseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

async function fetchText(url: string, init: RequestInit, timeoutMs?: number): Promise<string> {
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const res = await fetch(url, { ...init, ...(controller ? { signal: controller.signal } : {}) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${init.method || "GET"} ${res.status}: ${text}`);
    return text;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getText(baseUrl: string, endpoint: string, timeoutMs?: number): Promise<string> {
  return fetchText(new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString(), {
    method: "GET",
    headers: baseHeaders(),
  }, timeoutMs);
}

async function postText(baseUrl: string, endpoint: string, body: unknown, token?: string, timeoutMs?: number): Promise<string> {
  return fetchText(
    new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString(),
    {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify(body),
    },
    timeoutMs
  );
}

async function getUpdates(account: WeChatAccount, syncBuf: string, timeoutMs = 35000): Promise<any> {
  try {
    const raw = await postText(
      account.baseUrl || ILINK_BASE_URL,
      "ilink/bot/getupdates",
      { get_updates_buf: syncBuf, base_info: baseInfo() },
      account.token,
      timeoutMs
    );
    return parseWeixinApiJson(raw);
  } catch (err: any) {
    if (err?.name === "AbortError") return { ret: 0, msgs: [], get_updates_buf: syncBuf };
    throw err;
  }
}

async function sendMessage(account: WeChatAccount, body: Record<string, any>): Promise<any> {
  const raw = await postText(
    account.baseUrl || ILINK_BASE_URL,
    "ilink/bot/sendmessage",
    { ...body, base_info: baseInfo() },
    account.token,
    15000
  );
  const resp = parseWeixinApiJson(raw);
  if (resp.ret && resp.ret !== 0) throw new Error(`sendmessage ret=${resp.ret} errmsg=${resp.errmsg || ""}`);
  return resp;
}

async function getUploadUrl(account: WeChatAccount, payload: Record<string, any>): Promise<any> {
  const raw = await postText(
    account.baseUrl || ILINK_BASE_URL,
    "ilink/bot/getuploadurl",
    { ...payload, base_info: baseInfo() },
    account.token,
    15000
  );
  return parseWeixinApiJson(raw);
}

function aesPaddedSize(size: number) {
  return Math.ceil((size + 1) / 16) * 16;
}

function encryptAesEcb(plaintext: Buffer, key: Buffer) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function decryptAesEcb(ciphertext: Buffer, key: Buffer) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error("无法解析微信媒体 AES key");
}

function sniffImageMime(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString("ascii") === "GIF87a") return "image/gif";
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "image/jpeg";
}

async function uploadBufferToCdn(params: {
  buf: Buffer;
  uploadFullUrl?: string;
  uploadParam?: string;
  filekey: string;
  aeskey: Buffer;
}): Promise<string> {
  const ciphertext = encryptAesEcb(params.buf, params.aeskey);
  const url = params.uploadFullUrl?.trim()
    || `${ILINK_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam || "")}&filekey=${encodeURIComponent(params.filekey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(ciphertext),
  });
  if (!res.ok) throw new Error(`CDN upload ${res.status}: ${await res.text()}`);
  const encryptedParam = res.headers.get("x-encrypted-param");
  if (!encryptedParam) throw new Error("CDN upload missing x-encrypted-param");
  return encryptedParam;
}

export interface WeChatLoginPollResult {
  status: string;
  qrcodeUrl?: string;
  qrDataUrl?: string;
  connected?: boolean;
  account?: WeChatAccount;
  message?: string;
  baseUrl?: string;
}

export class WeChatILinkClient {
  private readonly logins = new Map<string, WeChatLoginSession>();

  async createLoginSession(): Promise<{ sessionKey: string; qrcodeUrl: string; qrDataUrl: string }> {
    const sessionKey = crypto.randomUUID();
    const raw = await postText(
      ILINK_BASE_URL,
      "ilink/bot/get_bot_qrcode?bot_type=3",
      { local_token_list: [] },
      undefined,
      15000
    );
    const resp = JSON.parse(raw);
    const qrcode = String(resp.qrcode || "");
    const qrcodeUrl = String(resp.qrcode_img_content || "");
    if (!qrcode || !qrcodeUrl) throw new Error("微信二维码生成失败，请稍后重试。");
    const login: WeChatLoginSession = {
      sessionKey,
      qrcode,
      qrcodeUrl,
      startedAt: Date.now(),
      currentBaseUrl: ILINK_BASE_URL,
      status: "wait",
    };
    this.logins.set(sessionKey, login);
    return { sessionKey, qrcodeUrl, qrDataUrl: await QRCode.toDataURL(qrcodeUrl, { margin: 1, width: 260 }) };
  }

  setVerifyCode(sessionKey: string, code: string) {
    const login = this.logins.get(sessionKey);
    if (login) login.pendingVerifyCode = code.trim();
  }

  async pollLogin(sessionKey: string): Promise<WeChatLoginPollResult> {
    const login = this.logins.get(sessionKey);
    if (!login) return { status: "expired", message: "登录会话不存在或已过期。" };
    const params = new URLSearchParams({ qrcode: login.qrcode });
    if (login.pendingVerifyCode) params.set("verify_code", login.pendingVerifyCode);
    let resp: any;
    try {
      const raw = await getText(login.currentBaseUrl, `ilink/bot/get_qrcode_status?${params.toString()}`, 15000);
      resp = JSON.parse(raw);
    } catch {
      return { status: login.status || "wait", message: "等待扫码中" };
    }
    const status = String(resp.status || "wait");
    login.status = status;
    if (status === "scaned_but_redirect" && resp.redirect_host) {
      login.currentBaseUrl = `https://${resp.redirect_host}`;
    }
    if (status === "need_verifycode") {
      return { status, message: "请输入手机微信显示的数字验证码。" };
    }
    if (status === "confirmed") {
      login.pendingVerifyCode = undefined;
      this.logins.delete(sessionKey);
      const account: WeChatAccount = {
        accountId: String(resp.ilink_bot_id || ""),
        token: String(resp.bot_token || ""),
        baseUrl: String(resp.baseurl || login.currentBaseUrl || ILINK_BASE_URL),
        userId: resp.ilink_user_id ? String(resp.ilink_user_id) : undefined,
        savedAt: new Date().toISOString(),
      };
      if (!account.token) return { status: "error", message: "微信登录确认但未返回 token。" };
      return { status: "confirmed", connected: true, account };
    }
    if (status === "binded_redirect") {
      this.logins.delete(sessionKey);
      return { status, message: "这个微信账号已经绑定过其他实例，不能重复绑定。" };
    }
    if (status === "expired" || status === "verify_code_blocked") {
      this.logins.delete(sessionKey);
    }
    return { status, qrcodeUrl: login.qrcodeUrl, message: status === "scaned" ? "已扫码，请在手机上确认。" : undefined };
  }

  async getUpdates(account: WeChatAccount, syncBuf: string): Promise<any> {
    return getUpdates(account, syncBuf);
  }

  async sendText(account: WeChatAccount, to: string, text: string, contextToken: string, refMsg?: Record<string, any>): Promise<void> {
    const textItem: Record<string, any> = { type: MessageItemType.TEXT, text_item: { text } };
    if (refMsg) textItem.ref_msg = refMsg;
    await sendMessage(account, {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        item_list: [textItem],
        context_token: contextToken || undefined,
      },
    });
  }

  async downloadImage(item: Record<string, any>): Promise<{ buffer: Buffer; mime: string } | null> {
    const image = item.image_item;
    const media = image?.media;
    if (!media?.encrypt_query_param && !media?.full_url) return null;
    const keyBase64 = image?.aeskey
      ? Buffer.from(String(image.aeskey), "hex").toString("base64")
      : media?.aes_key;
    const url = media.full_url
      || `${ILINK_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param || "")}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`下载微信图片失败: ${res.status}`);
    let buffer = Buffer.from(await res.arrayBuffer());
    if (keyBase64) {
      buffer = decryptAesEcb(buffer, parseAesKey(String(keyBase64)));
    }
    return { buffer, mime: sniffImageMime(buffer) };
  }

  async sendImage(account: WeChatAccount, to: string, filePath: string, mime: string, contextToken: string): Promise<void> {
    const plaintext = await fs.readFile(filePath);
    const rawsize = plaintext.length;
    const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    const filesize = aesPaddedSize(rawsize);
    const filekey = crypto.randomBytes(16).toString("hex");
    const aeskey = crypto.randomBytes(16);
    const uploadResp = await getUploadUrl(account, {
      filekey,
      media_type: 1,
      to_user_id: to,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskey.toString("hex"),
    });
    const downloadParam = await uploadBufferToCdn({
      buf: plaintext,
      uploadFullUrl: uploadResp.upload_full_url,
      uploadParam: uploadResp.upload_param,
      filekey,
      aeskey,
    });
    await sendMessage(account, {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        item_list: [{
          type: MessageItemType.IMAGE,
          image_item: {
            media: {
              encrypt_query_param: downloadParam,
              aes_key: Buffer.from(aeskey.toString("hex")).toString("base64"),
              encrypt_type: 1,
            },
            mid_size: filesize,
          },
        }],
        context_token: contextToken || undefined,
      },
    });
  }
  async sendFile(account: WeChatAccount, to: string, filePath: string, mime: string, fileName: string, contextToken: string): Promise<void> {
    const plaintext = await fs.readFile(filePath);
    const rawsize = plaintext.length;
    const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    const filesize = aesPaddedSize(rawsize);
    const filekey = crypto.randomBytes(16).toString("hex");
    const aeskey = crypto.randomBytes(16);
    const uploadResp = await getUploadUrl(account, {
      filekey,
      media_type: 3,
      to_user_id: to,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskey.toString("hex"),
    });
    const downloadParam = await uploadBufferToCdn({
      buf: plaintext,
      uploadFullUrl: uploadResp.upload_full_url,
      uploadParam: uploadResp.upload_param,
      filekey,
      aeskey,
    });
    await sendMessage(account, {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        item_list: [{
          type: MessageItemType.FILE,
          file_item: {
            media: {
              encrypt_query_param: downloadParam,
              aes_key: Buffer.from(aeskey.toString("hex")).toString("base64"),
              encrypt_type: 1,
            },
            file_name: fileName,
            len: String(rawsize),
          },
        }],
        context_token: contextToken || undefined,
      },
    });
  }

}
