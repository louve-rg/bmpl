/**
 * Applying for a job from the phone. Mirrors web's ApplyForm.tsx rule exactly, so
 * the same answer to the same question reaches the employer as the same record
 * whatever device was used:
 *  - ONLY SINGLE_CHOICE and MULTIPLE_CHOICE answers are sent as `choices`;
 *  - EVERY other type (SHORT_TEXT, LONG_TEXT, YES_NO, NUMBER, DATE) is sent as `text`;
 *  - YES_NO is the literal text "Yes" or "No", never `choices`.
 * The server enforces required questions and every refusal; this file only
 * collects, and shows the server's own words.
 */
import type { ApplicationSubmission, JobQuestion } from './jobs';
import { ApiError } from './http';

export interface AnswerState {
  text: string;
  choices: string[];
}
export type AnswerMap = Record<string, AnswerState>;

export const isChoiceType = (t: JobQuestion['type']): boolean => t === 'SINGLE_CHOICE' || t === 'MULTIPLE_CHOICE';

export const YES_NO_ANSWERS = ['Yes', 'No'] as const;

export function answerFilled(q: JobQuestion, a: AnswerState | undefined): boolean {
  if (!a) return false;
  return isChoiceType(q.type) ? a.choices.length > 0 : a.text.trim().length > 0;
}

/** Required questions with no answer yet. */
export const unanswered = (questions: JobQuestion[], answers: AnswerMap): JobQuestion[] =>
  questions.filter((q) => q.required && !answerFilled(q, answers[q.id]));

export const REQUIRED_MISSING_MESSAGE = 'Please answer all required questions before submitting.';

export function buildSubmission(jobId: string, questions: JobQuestion[], answers: AnswerMap, coverLetter: string): ApplicationSubmission {
  const out: NonNullable<ApplicationSubmission['answers']> = [];
  for (const q of questions) {
    const a = answers[q.id];
    if (!a) continue;
    if (isChoiceType(q.type)) {
      if (a.choices.length > 0) out.push({ questionId: q.id, choices: a.choices });
    } else if (a.text.trim()) {
      out.push({ questionId: q.id, text: a.text.trim() });
    }
  }
  const letter = coverLetter.trim();
  return { jobId, ...(letter ? { coverLetter: letter } : {}), answers: out };
}

/** The server's refusal that means "you already have an active application for this job". */
export const isDuplicateApplication = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 400 && /already have an active application/i.test(e.message);

/** What to show for a failed submit: the server's own words (403/404/400 each carry their reason). */
export function applyErrorText(e: unknown): string {
  if (e instanceof ApiError && e.kind === 'network') return 'No connection. Your application was not sent; try again.';
  return e instanceof Error && e.message ? e.message : 'Unable to submit your application.';
}
