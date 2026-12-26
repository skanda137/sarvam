// Game rules. Pure code: no AI, no network, no storage.

export const PRIZES = ["firstFive", "top", "middle", "bottom", "full"] as const;
export type Prize = (typeof PRIZES)[number];

/** 3 rows of 9 cells. 0 is a blank cell. */
export type Ticket = number[][];

export const MIN_STORIES = 5;
export const MAX_STORIES = 10;

function randomInt(max: number): number {
  // Rejection sampling keeps every value equally likely.
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buffer = new Uint32Array(1);
  let value: number;
  do {
    crypto.getRandomValues(buffer);
    value = buffer[0]!;
  } while (value >= limit);
  return value % max;
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/** All 90 numbers in a plain random order. */
export function makeDraw(): number[] {
  return shuffle(range(1, 90));
}

function columnRange(column: number): number[] {
  if (column === 0) return range(1, 9);
  if (column === 8) return range(80, 90);
  return range(column * 10, column * 10 + 9);
}

export function makeTicket(): Ticket {
  let rows: Set<number>[];
  do {
    rows = [0, 1, 2].map(() => new Set(shuffle(range(0, 8)).slice(0, 5)));
  } while (range(0, 8).some((column) => !rows.some((row) => row.has(column))));

  const ticket: Ticket = [0, 1, 2].map(() => Array<number>(9).fill(0));
  for (const column of range(0, 8)) {
    const used = [0, 1, 2].filter((row) => rows[row]!.has(column));
    const numbers = shuffle(columnRange(column)).slice(0, used.length).sort((a, b) => a - b);
    used.forEach((row, i) => (ticket[row]![column] = numbers[i]!));
  }
  return ticket;
}

export function claimIsValid(ticket: Ticket, called: ReadonlySet<number>, prize: Prize): boolean {
  const rows = ticket.map((row) => row.filter((n) => n !== 0));
  const complete = (numbers: number[]) => numbers.every((n) => called.has(n));
  switch (prize) {
    case "firstFive":
      return rows.flat().filter((n) => called.has(n)).length >= 5;
    case "top":
      return complete(rows[0]!);
    case "middle":
      return complete(rows[1]!);
    case "bottom":
      return complete(rows[2]!);
    case "full":
      return complete(rows.flat());
  }
}

const DIGIT_BLOCKS = [0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66];

function toAsciiDigits(text: string): string {
  return [...text]
    .map((char) => {
      const code = char.codePointAt(0)!;
      const block = DIGIT_BLOCKS.find((start) => code >= start && code <= start + 9);
      return block === undefined ? char : String(code - block);
    })
    .join("");
}

/** A year from 1900 to 2099 becomes its last two digits. Anything else must already be 1 to 90. */
function toTambolaNumber(value: number): number | null {
  const number = value >= 1900 && value <= 2099 ? value % 100 : value;
  return Number.isInteger(number) && number >= 1 && number <= 90 ? number : null;
}

/**
 * Checks a number the language model says it found.
 * `heard` must be an exact quote from the transcript. If the quote holds digits, the digits decide, not the model.
 */
export function checkSuggestion(transcript: string, heard: string, value: number): number | null {
  if (heard.trim() === "" || !transcript.includes(heard)) return null;
  const digits = toAsciiDigits(heard).match(/\d+/g);
  if (digits === null) return toTambolaNumber(value);
  return digits.length === 1 ? toTambolaNumber(Number(digits[0])) : null;
}
