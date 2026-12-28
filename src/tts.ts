export interface TtsConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  format: string;
  autoTts: boolean;
  autoTtsProbability: number;
  autoTtsMaxCount: number;
}

export const DEFAULT_TTS_CONFIG: TtsConfig = {
  enabled: false,
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4o-mini-tts",
  voice: "alloy",
  format: "mp3",
  autoTts: false,
  autoTtsProbability: 0.2,
  autoTtsMaxCount: 1,
};

export function normalizeTtsConfig(input: Partial<TtsConfig> | null | undefined): TtsConfig {
  const merged = { ...DEFAULT_TTS_CONFIG, ...(input || {}) };
  return {
    enabled: !!merged.enabled,
    baseUrl: String(merged.baseUrl || DEFAULT_TTS_CONFIG.baseUrl).trim().replace(/\/+$/, ""),
    apiKey: String(merged.apiKey || "").trim(),
    model: String(merged.model || DEFAULT_TTS_CONFIG.model).trim(),
    voice: String(merged.voice || DEFAULT_TTS_CONFIG.voice).trim(),
    format: String(merged.format || "mp3").trim().toLowerCase(),
    autoTts: !!merged.autoTts,
    autoTtsProbability: Math.max(0, Math.min(1, Number(merged.autoTtsProbability ?? 0.2))),
    autoTtsMaxCount: Math.max(0, Math.floor(Number(merged.autoTtsMaxCount ?? 1))),
  };
}

export function mimeForAudioFormat(format: string): string {
  switch (format) {
    case "wav": return "audio/wav";
    case "opus": return "audio/ogg";
    case "aac": return "audio/aac";
    case "flac": return "audio/flac";
    case "pcm": return "audio/L16";
    case "mp3":
    default:
      return "audio/mpeg";
  }
}

export function extensionForAudioFormat(format: string): string {
  switch (format) {
    case "wav": return "wav";
    case "opus": return "ogg";
    case "aac": return "aac";
    case "flac": return "flac";
    case "pcm": return "pcm";
    case "mp3":
    default:
      return "mp3";
  }
}

export async function synthesizeTts(config: TtsConfig, text: string): Promise<{ buffer: Buffer; mime: string; extension: string }> {
  if (!config.enabled) throw new Error("TTS 未启用。");
  if (!config.apiKey) throw new Error("TTS 未配置 API Key。");
  const format = config.format || "mp3";
  const url = `${config.baseUrl}/audio/speech`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      input: text,
      voice: config.voice,
      response_format: format,
    }),
  });
  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(errorText || `TTS 请求失败（${response.status}）`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error("TTS 返回了空音频。");
  return { buffer, mime: mimeForAudioFormat(format), extension: extensionForAudioFormat(format) };
}
