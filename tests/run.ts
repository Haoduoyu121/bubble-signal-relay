import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelayStore } from "../src/db.js";
import { importPackageIntoStore } from "../src/importer.js";
import { ReplyEngine } from "../src/engine/replyEngine.js";
import { getRoleSignalState, deriveRoleSignalActivity } from "../src/engine/roleSignal.js";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0d8AAAAASUVORK5CYII=";

function samplePackage() {
  return {
    app: "heartbox",
    version: 1,
    modules: {
      characters: [
        { id: "char-a", name: "角色A", avatarBlobId: "avatar-a" },
        { id: "char-b", name: "角色B" },
      ],
      characterSettings: [
        {
          characterId: "char-a",
          replyDelayMin: 0,
          replyDelayMax: 0,
          minRepliesPerTurn: 1,
          maxRepliesPerTurn: 1,
          allowReadNoReply: false,
          cardTypeWeights: { text: 1, sticker: 0, image: 0, emoji: 0, pat: 0 },
          roleSignalAutoAdjust: false,
        },
      ],
      cardGroups: [
        { id: "group-a-text", ownerType: "character", ownerId: "char-a", name: "A文字", kind: "text", order: 0 },
        { id: "group-a-img", ownerType: "character", ownerId: "char-a", name: "A图片", kind: "image", order: 1 },
        { id: "group-b", ownerType: "character", ownerId: "char-b", name: "B文字", kind: "text", order: 0 },
      ],
      cards: [
        { id: "card-a-text", groupId: "group-a-text", ownerType: "character", ownerId: "char-a", kind: "text", content: "你好，我是A。", createdAt: 1, updatedAt: 1 },
        { id: "card-a-img", groupId: "group-a-img", ownerType: "character", ownerId: "char-a", kind: "image", content: "img-a", createdAt: 1, updatedAt: 1 },
        { id: "card-b", groupId: "group-b", ownerType: "character", ownerId: "char-b", kind: "text", content: "B的卡", createdAt: 1, updatedAt: 1 },
      ],
      blobs: [
        { id: "avatar-a", mime: "image/png", data: `data:image/png;base64,${PNG_1X1}` },
        { id: "img-a", mime: "image/png", data: `data:image/png;base64,${PNG_1X1}` },
      ],
    },
  };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsr-test-"));
  const store = new RelayStore(dataDir);
  const imported = importPackageIntoStore(store, samplePackage() as any, "char-a");
  assert.equal(imported.character.id, "char-a");
  assert.equal(imported.cardCount, 2);
  assert.equal(imported.blobCount, 2);
  assert.equal(store.listCards().some((card) => card.id === "card-b"), false);
  assert.ok(store.getBlobPath("img-a"));

  const engine = new ReplyEngine(store, { random: () => 0.5, sleep: async () => {}, now: () => 1000 });
  const result = await engine.processIncomingText("在吗？");
  assert.equal(result.userMessage.content, "在吗？");
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].content, "你好，我是A。");
  assert.equal(result.messages[0].role, "character");
  assert.ok(store.listMessages().length >= 2);
  assert.ok(store.getMirrorHeadSeq() >= 2);
  const snapshot = store.getMirrorSnapshot();
  assert.equal(snapshot.character?.id, "char-a");
  assert.equal(snapshot.cards.length, 2);

  // Switch to image card and verify a media group is created and persisted.
  store.setMeta("settings", {
    ...store.getSettings(),
    cardTypeWeights: { text: 0, sticker: 0, image: 1, emoji: 0, pat: 0 },
  });
  const imageResult = await engine.processIncomingText("发张图");
  assert.equal(imageResult.messages.length, 1);
  assert.equal(imageResult.messages[0].kind, "media_group");
  const mediaGroup = store.getMediaGroup(String(imageResult.messages[0].mediaGroupId));
  assert.ok(mediaGroup);
  assert.equal(mediaGroup?.attachments.length, 1);
  assert.ok(store.getBlobPath(String(mediaGroup?.attachments[0].blobId)));

  for (const [id, content] of [["splice-1", "片段一"], ["splice-2", "片段二"]] as const) {
    store.upsertCard({
      id,
      groupId: "group-a-text",
      ownerType: "character",
      ownerId: "char-a",
      kind: "text",
      content,
      createdAt: 2,
      updatedAt: 2,
    } as any);
  }
  store.setMeta("settings", {
    ...store.getSettings(),
    allowRephrase: false,
    allowCharacterRequestResend: false,
    cardTypeWeights: { text: 1, sticker: 0, image: 0, emoji: 0, pat: 0 },
    allowSpliceCard: true,
    spliceCardProbability: 1,
    spliceCardMinSegments: 2,
    spliceCardMaxSegments: 2,
    allowSpliceLearn: false,
    quoteProbability: 0,
  });
  const spliceResult = await engine.processIncomingText("拼一句");
  assert.ok(spliceResult.messages.some((message) => message.kind === "splice_card"));
  const spliceMessage = spliceResult.messages.find((message) => message.kind === "splice_card");
  assert.ok(spliceMessage?.content);

  store.setMeta("settings", {
    ...store.getSettings(),
    allowRephrase: false,
    allowCharacterRequestResend: false,
    cardTypeWeights: { text: 1, sticker: 0, image: 0, emoji: 0, pat: 0 },
    allowSpliceCard: false,
    quoteProbability: 1,
  });
  const quoted = await engine.processIncomingText("引用测试", undefined, { wechatMessageId: "wx-msg-123" });
  assert.equal(quoted.messages[0].replyToId, quoted.userMessage.id);
  assert.equal(quoted.messages[0].wechatRefMsg?.message_item?.text_item?.text, "引用测试");
  assert.equal(quoted.messages[0].wechatRefMsg?.message_item?.msg_id, "wx-msg-123");

  // Optional TTS: a local OpenAI-compatible speech endpoint returns a fake MP3.
  const fakeServer = http.createServer((request, response) => {
    if (request.method === "POST" && request.url === "/audio/speech") {
      response.setHeader("Content-Type", "audio/mpeg");
      response.end(Buffer.from("fake-mp3-audio"));
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  });
  await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", resolve));
  const address = fakeServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  store.setMeta("tts.config", {
    enabled: true,
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: "test-key",
    model: "tts-test",
    voice: "alloy",
    format: "mp3",
    autoTts: true,
    autoTtsProbability: 1,
    autoTtsMaxCount: 1,
  });
  store.setMeta("settings", {
    ...store.getSettings(),
    allowRephrase: false,
    allowCharacterRequestResend: false,
    cardTypeWeights: { text: 1, sticker: 0, image: 0, emoji: 0, pat: 0 },
    ttsAutoTTSOverride: "on",
    allowSpliceCard: false,
    quoteProbability: 0,
  });
  const ttsResult = await engine.processIncomingText("语音测试");
  assert.equal(ttsResult.messages.length, 1);
  assert.equal(ttsResult.messages[0].kind, "audio");
  assert.ok(ttsResult.messages[0].audioBlobId);
  assert.ok(store.getBlobPath(String(ttsResult.messages[0].audioBlobId)));
  await new Promise<void>((resolve) => fakeServer.close(() => resolve()));

  const activity = deriveRoleSignalActivity(store.listMessages(), 1000);
  const signal = getRoleSignalState("char-a", 1000, activity);
  assert.ok(signal.strength >= 30 && signal.strength <= 94);
  assert.ok(signal.label);

  const directDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsr-direct-test-"));
  const directStore = new RelayStore(directDir);
  const modules = (samplePackage() as any).modules;
  const directImported = importPackageIntoStore(directStore, {
    app: "heartbox",
    version: 1,
    characters: modules.characters,
    characterSettings: modules.characterSettings,
    cardGroups: modules.cardGroups,
    cards: modules.cards,
    blobs: modules.blobs,
  } as any, "char-a");
  assert.equal(directImported.cardCount, 2);
  assert.ok(directStore.getBlobPath("img-a"));
  directStore.close();
  fs.rmSync(directDir, { recursive: true, force: true });

  store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log("relay tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
