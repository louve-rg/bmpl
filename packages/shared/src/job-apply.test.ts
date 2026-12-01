import { describe, expect, it } from 'vitest';
import { buildApplicationAnswers, isChoiceType, unansweredRequired, YES_NO_ANSWERS, type ApplicationQuestion } from './job-apply';
import { JOB_QUESTION_TYPES } from './jobs';

const q = (id: string, type: ApplicationQuestion['type'], required = false): ApplicationQuestion => ({ id, type, required });

describe('application answer mapping', () => {
  it('only the two choice types are choice types, across every question type', () => {
    expect(JOB_QUESTION_TYPES.filter(isChoiceType)).toEqual(['SINGLE_CHOICE', 'MULTIPLE_CHOICE']);
  });
  it('YES_NO answers are the literals Yes and No', () => {
    expect([...YES_NO_ANSWERS]).toEqual(['Yes', 'No']);
  });
  it('every non-choice type sends text, trimmed; choice types send choices', () => {
    const qs = JOB_QUESTION_TYPES.map((t) => q(t, t));
    const answers = Object.fromEntries(
      JOB_QUESTION_TYPES.map((t) => [t, isChoiceType(t) ? { text: '', choices: ['A'] } : { text: ' x ', choices: [] }]),
    );
    expect(buildApplicationAnswers(qs, answers)).toEqual([
      { questionId: 'SHORT_TEXT', text: 'x' },
      { questionId: 'LONG_TEXT', text: 'x' },
      { questionId: 'YES_NO', text: 'x' },
      { questionId: 'SINGLE_CHOICE', choices: ['A'] },
      { questionId: 'MULTIPLE_CHOICE', choices: ['A'] },
      { questionId: 'NUMBER', text: 'x' },
      { questionId: 'DATE', text: 'x' },
    ]);
  });
  it('unanswered and blank answers are omitted', () => {
    expect(buildApplicationAnswers([q('a', 'SHORT_TEXT'), q('b', 'SINGLE_CHOICE')], { a: { text: '  ', choices: [] }, b: { text: '', choices: [] } })).toEqual([]);
  });
  it('required questions with no answer are reported', () => {
    const qs = [q('a', 'SHORT_TEXT', true), q('b', 'MULTIPLE_CHOICE', true), q('c', 'YES_NO', false)];
    expect(unansweredRequired(qs, { a: { text: 'ok', choices: [] } }).map((x) => x.id)).toEqual(['b']);
  });
});
