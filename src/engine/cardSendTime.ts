import type { Card } from "../types.js";

export const CARD_SEND_PERIODS: Array<{ key: string; start: number; end: number }> = [
  { key: "late_night", start: 0, end: 6 * 60 },
  { key: "morning", start: 6 * 60, end: 12 * 60 },
  { key: "noon", start: 12 * 60, end: 18 * 60 },
  { key: "evening", start: 18 * 60, end: 24 * 60 },
];

export function parseClockTime(value?: string): number | null {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function isInRange(current: number, start: number, end: number): boolean {
  if (start === end) return true;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

export function isCardSendableAt(
  card: Pick<Card, "cardSendPeriods" | "cardSendStart" | "cardSendEnd">,
  at: Date = new Date()
): boolean {
  const periods = card.cardSendPeriods || [];
  const start = parseClockTime(card.cardSendStart);
  const end = parseClockTime(card.cardSendEnd);
  const hasCustom = start !== null && end !== null;
  if (periods.length === 0 && !hasCustom) return true;

  const current = at.getHours() * 60 + at.getMinutes();
  if (periods.some((period) => {
    const item = CARD_SEND_PERIODS.find((entry) => entry.key === period);
    return !!item && isInRange(current, item.start, item.end);
  })) return true;
  if (hasCustom && isInRange(current, start!, end!)) return true;
  return false;
}
