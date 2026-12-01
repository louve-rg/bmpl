/**
 * How a seeker's answers to a job's screening questions become the application
 * payload. Single-sourced so web and mobile send the SAME record for the same
 * answers (the employer sees `answerText` / `answerChoices` snapshots, so a rule
 * stated twice would show the same answer differently by device).
 *
 * The rule (the API takes only `text` and `choices`):
 *  - ONLY SINGLE_CHOICE and MULTIPLE_CHOICE send `choices`;
 *  - every other type (SHORT_TEXT, LONG_TEXT, YES_NO, NUMBER, DATE) sends `text`;
 *  - YES_NO is the literal text "Yes" or "No", never `choices`.
 * An unanswered question is omitted. Required questions are checked here before
 * sending; the server enforces them too.
 */
import type { JobQuestionType } from './jobs';

/** What a seeker has entered for one question. */
export interface ApplicationAnswerState {
  text: string;
  choices: string[];
}

/** The part of a screening question this rule reads. */
export interface ApplicationQuestion {
  id: string;
  type: JobQuestionType;
  required: boolean;
}

export interface ApplicationAnswerPayload {
  questionId: string;
  text?: string;
  choices?: string[];
}

export const isChoiceType = (t: JobQuestionType): boolean => t === 'SINGLE_CHOICE' || t === 'MULTIPLE_CHOICE';

/** The only two answers a YES_NO question sends, as `text`. */
export const YES_NO_ANSWERS = ['Yes', 'No'] as const;

export function answerFilled(q: Pick<ApplicationQuestion, 'type'>, a: ApplicationAnswerState | undefined): boolean {
  if (!a) return false;
  return isChoiceType(q.type) ? a.choices.length > 0 : a.text.trim().length > 0;
}

/** Required questions with no answer yet. */
export const unansweredRequired = <Q extends ApplicationQuestion>(
  questions: Q[],
  answers: Record<string, ApplicationAnswerState>,
): Q[] => questions.filter((q) => q.required && !answerFilled(q, answers[q.id]));

export function buildApplicationAnswers(
  questions: ApplicationQuestion[],
  answers: Record<string, ApplicationAnswerState>,
): ApplicationAnswerPayload[] {
  const out: ApplicationAnswerPayload[] = [];
  for (const q of questions) {
    const a = answers[q.id];
    if (!a) continue;
    if (isChoiceType(q.type)) {
      if (a.choices.length > 0) out.push({ questionId: q.id, choices: a.choices });
    } else if (a.text.trim()) {
      out.push({ questionId: q.id, text: a.text.trim() });
    }
  }
  return out;
}
