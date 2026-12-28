import type { BlobRecord, Card, CardGroup, Character, CharacterSettings, SetupPackage } from "./types.js";
import type { RelayStore, SelectedImportData } from "./db.js";

function moduleRows(pkg: SetupPackage, ...names: string[]): any[] {
  const modules = pkg.modules || {};
  for (const name of names) {
    const value = modules[name];
    if (Array.isArray(value)) return value;
  }
  return [];
}

function packageCharacters(pkg: SetupPackage): Character[] {
  const rows = Array.isArray((pkg as any).characters)
    ? (pkg as any).characters
    : moduleRows(pkg, "characters");
  return Array.isArray(rows) ? (rows as Character[]) : [];
}

function packageSettings(pkg: SetupPackage): CharacterSettings[] {
  const rows = Array.isArray((pkg as any).characterSettings)
    ? (pkg as any).characterSettings
    : moduleRows(pkg, "characterSettings");
  return Array.isArray(rows) ? (rows as CharacterSettings[]) : [];
}

function packageGroups(pkg: SetupPackage): CardGroup[] {
  const rows = Array.isArray((pkg as any).cardGroups)
    ? (pkg as any).cardGroups
    : moduleRows(pkg, "cardGroups");
  return Array.isArray(rows) ? (rows as CardGroup[]) : [];
}

function packageCards(pkg: SetupPackage): Card[] {
  const rows = Array.isArray((pkg as any).cards)
    ? (pkg as any).cards
    : moduleRows(pkg, "cards");
  return Array.isArray(rows) ? (rows as Card[]) : [];
}

function packageBlobs(pkg: SetupPackage): BlobRecord[] {
  const rows = Array.isArray((pkg as any).blobs)
    ? (pkg as any).blobs
    : moduleRows(pkg, "blobs");
  return Array.isArray(rows) ? (rows as BlobRecord[]) : [];
}

export function analyzePackage(pkg: SetupPackage) {
  if (!pkg || pkg.app !== "heartbox") {
    throw new Error("不是有效的泡泡信号备份文件：缺少 app=heartbox。");
  }
  const characters = packageCharacters(pkg);
  if (characters.length === 0) throw new Error("备份中没有找到角色。");
  return {
    app: pkg.app,
    version: pkg.version,
    characters: characters.map((character) => ({
      id: character.id,
      name: character.name,
      remark: character.remark,
      avatarBlobId: character.avatarBlobId,
    })),
  };
}

function mediaBlobIdsForCard(card: Card): string[] {
  const ids: string[] = [];
  if (card.imageBlobId) ids.push(card.imageBlobId);
  if (card.ttsAudioBlobId) ids.push(card.ttsAudioBlobId);
  if (["image", "sticker", "avatar"].includes(card.kind) && card.content) ids.push(card.content);
  return ids.filter(Boolean);
}

export function buildSelectionFromPackage(
  pkg: SetupPackage,
  characterId: string,
  options: { includePublic?: boolean } = {}
): SelectedImportData {
  if (!pkg || pkg.app !== "heartbox") {
    throw new Error("不是有效的泡泡信号备份文件：缺少 app=heartbox。");
  }
  const includePublic = options.includePublic !== false;
  const character = packageCharacters(pkg).find((item) => item.id === characterId);
  if (!character) throw new Error("备份中没有找到选中的角色。");

  const settings = packageSettings(pkg).find((item) => item.characterId === characterId) || { characterId };
  const allGroups = packageGroups(pkg);
  const selectedGroups = allGroups.filter((group) => {
    if (group.ownerType === "character" && group.ownerId === characterId) return true;
    if (group.ownerType === "memory" && group.ownerId === characterId) return true;
    if (includePublic && group.ownerType === "public") return true;
    return false;
  });
  const groupIds = new Set(selectedGroups.map((group) => group.id));
  const cards = packageCards(pkg).filter((card) => groupIds.has(card.groupId)).map((card) => ({
    ...card,
    // Never import a card that points at another character's private library.
    groupId: card.groupId,
  }));

  const referenced = new Set<string>();
  if (character.avatarBlobId) referenced.add(character.avatarBlobId);
  for (const group of selectedGroups) {
    if (group.coverBlobId) referenced.add(group.coverBlobId);
  }
  for (const card of cards) {
    for (const id of mediaBlobIdsForCard(card)) referenced.add(id);
  }

  const blobRows = packageBlobs(pkg);
  const blobs = blobRows
    .filter((blob) => referenced.has(blob.id))
    .map((record) => {
      const dataUri = typeof record.data === "string" ? record.data : "";
      const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(dataUri);
      if (!match) return null;
      const mime = String(record.mime || match[1] || "application/octet-stream");
      const buffer = Buffer.from(match[2], "base64");
      if (!buffer.length) return null;
      return { record, mime, buffer };
    })
    .filter(Boolean) as SelectedImportData["blobs"];

  return {
    character: { ...character, id: characterId },
    settings: { ...settings, characterId },
    groups: selectedGroups,
    cards,
    blobs,
  };
}

export function importPackageIntoStore(
  store: RelayStore,
  pkg: SetupPackage,
  characterId: string,
  options: { includePublic?: boolean } = {}
) {
  const selection = buildSelectionFromPackage(pkg, characterId, options);
  store.replaceSelection(selection);
  return {
    character: selection.character,
    characterId,
    cardCount: selection.cards.length,
    groupCount: selection.groups.length,
    blobCount: selection.blobs.length,
  };
}
