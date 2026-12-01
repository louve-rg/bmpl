/**
 * Applying for a job from the phone. The question-type -> payload rule (only
 * SINGLE_CHOICE and MULTIPLE_CHOICE send `choices`; every other type, YES_NO
 * included as "Yes"/"No", sends `text`) is @bmpl/shared's job-apply.ts, the same
 * one web's ApplyForm uses. The server enforces required questions and every
 * refusal; this file only collects, and shows the server's own words.
 */
import {
  YES_NO_ANSWERS,
  answerFilled,
  buildApplicationAnswers,
  isChoiceType,
  unansweredRequired,
  type ApplicationAnswerState,
} from '@bmpl/shared';
import type { ApplicationSubmission, JobQuestion } from './jobs';
import { ApiError } from './http';

export { YES_NO_ANSWERS, answerFilled, isChoiceType };

export type AnswerState = ApplicationAnswerState;
export type AnswerMap = Record<string, AnswerState>;

/** Required questions with no answer yet. */
export const unanswered = (questions: JobQuestion[], answers: AnswerMap): JobQuestion[] => unansweredRequired(questions, answers);

export const REQUIRED_MISSING_MESSAGE = 'Please answer all required questions before submitting.';

export function buildSubmission(jobId: string, questions: JobQuestion[], answers: AnswerMap, coverLetter: string): ApplicationSubmission {
  const letter = coverLetter.trim();
  return { jobId, ...(letter ? { coverLetter: letter } : {}), answers: buildApplicationAnswers(questions, answers) };
}

/** The server's refusal that means "you already have an active application for this job". */
export const isDuplicateApplication = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 400 && /already have an active application/i.test(e.message);

/** What to show for a failed submit: the server's own words (403/404/400 each carry their reason). */
export function applyErrorText(e: unknown): string {
  if (e instanceof ApiError && e.kind === 'network') return 'No connection. Your application was not sent; try again.';
  return e instanceof Error && e.message ? e.message : 'Unable to submit your application.';
}
