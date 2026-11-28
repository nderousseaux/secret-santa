// Type declaration for the browser-side CSV parser (public/csv.js), which is
// plain JS (no build step) but is also run by the test suite in Node.

export function isEmail(v: string): boolean;
export function normEmail(v: string): string;

export interface CsvParticipant {
  name: string;
  email: string; // normalized (trimmed, lowercase)
}

export interface CsvSuccess {
  participants: CsvParticipant[];
  exclusions: Record<string, string[]>; // normalized email -> excluded emails
}

export interface CsvFailure {
  errors: string[];
}

export type CsvParseResult = CsvSuccess | CsvFailure;

export function parseCsv(input: string): CsvParseResult;
