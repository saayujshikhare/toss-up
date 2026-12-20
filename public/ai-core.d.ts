import type { Question } from "../lib/questions";
import type { Verdict } from "../lib/grade";

export type ChatRole = "system" | "user" | "assistant";

export type ChatMessage = { role: ChatRole; content: string };

export declare const GRADE_LIMIT_MS: number;
export declare const GRADER_SYSTEM: string;
export declare const TUTOR_SYSTEM: string;

export declare function officialAnswer(
  question: Pick<Question, "answer" | "format" | "letter">,
): string;

export declare function questionPayload(
  question: Question,
  includeSteps?: boolean,
): Record<string, unknown>;

export declare function graderMessages(
  question: Question,
  studentAnswer: string,
): ChatMessage[];

export declare function tutorMessages(
  question: Question,
  studentAnswer: string,
  history?: { role: ChatRole; content: string }[],
): ChatMessage[];

export declare function extractJson(text: string): unknown;

export declare function cleanText(value: unknown, max: number): string;

export declare function parseGrade(content: string): {
  verdict: Verdict;
  reason: string;
};

export declare function parseTutor(content: string): {
  lines: string[];
  nextAction: string;
};

export declare function verdictHeadline(verdict: Verdict, answer: string): string;
