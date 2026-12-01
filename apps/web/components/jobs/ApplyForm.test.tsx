// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * ApplyForm turns a seeker's answers into the application payload. The mapping from
 * the seven question types onto the API's two answer fields is a RULE the employer's
 * records depend on:
 *  - ONLY SINGLE_CHOICE and MULTIPLE_CHOICE send `choices`;
 *  - every other type (SHORT_TEXT, LONG_TEXT, YES_NO, NUMBER, DATE) sends `text`;
 *  - YES_NO sends the literal text "Yes" or "No".
 * Required questions are enforced before sending (the server enforces too).
 * Mobile (apps/mobile) must send the same record for the same answers.
 */

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const apply = vi.fn();
vi.mock('../../lib/jobs', async (orig) => {
  const real = await orig<typeof import('../../lib/jobs')>();
  return {
    ...real,
    jobsApi: { ...real.jobsApi, getProfile: async () => ({ resumes: [] }), apply: (...a: unknown[]) => apply(...a) },
  };
});

import { ApplyForm } from './ApplyForm';
import type { JobQuestion } from '../../lib/jobs';

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const onSubmitted = vi.fn();

const q = (o: Partial<JobQuestion> & { id: string; type: JobQuestion['type'] }): JobQuestion =>
  ({ prompt: `Q-${o.id}`, required: false, options: null, ...o }) as JobQuestion;

async function render(questions: JobQuestion[]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<ApplyForm jobId="j1" jobSlug="cook" questions={questions} onSubmitted={onSubmitted} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
});

const text = () => container?.textContent ?? '';

/** The block (label wrapper or radio/checkbox group) that holds a question's prompt. */
function block(prompt: string): HTMLElement {
  const nodes = Array.from(container!.querySelectorAll('span.bmpl-label, label, div')) as HTMLElement[];
  const hit = nodes.find((n) => n.children.length === 0 && n.textContent?.replace(/ \*$/, '') === prompt);
  if (!hit) throw new Error(`no question "${prompt}"`);
  return (hit.closest('div') as HTMLElement) ?? hit;
}

async function typeInto(prompt: string, value: string) {
  const el = block(prompt).querySelector('input,textarea') as HTMLInputElement | HTMLTextAreaElement;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pick(prompt: string, option: string) {
  const label = (Array.from(block(prompt).querySelectorAll('label')) as HTMLElement[]).find((l) => l.textContent?.trim() === option);
  if (!label) throw new Error(`no option "${option}" under "${prompt}"`);
  await act(async () => {
    (label.querySelector('input') as HTMLInputElement).click();
  });
}

async function submit() {
  await act(async () => {
    container!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('ApplyForm answer payload', () => {
  it('sends YES_NO, NUMBER, DATE, SHORT_TEXT and LONG_TEXT as `text`, and only the two choice types as `choices`', async () => {
    await render([
      q({ id: 'yn', type: 'YES_NO' }),
      q({ id: 'num', type: 'NUMBER' }),
      q({ id: 'dt', type: 'DATE' }),
      q({ id: 'st', type: 'SHORT_TEXT' }),
      q({ id: 'lt', type: 'LONG_TEXT' }),
      q({ id: 'sc', type: 'SINGLE_CHOICE', options: ['Day', 'Night'] }),
      q({ id: 'mc', type: 'MULTIPLE_CHOICE', options: ['Grill', 'Bar', 'Till'] }),
    ]);
    await pick('Q-yn', 'Yes');
    await typeInto('Q-num', '4');
    await typeInto('Q-dt', '2027-01-15');
    await typeInto('Q-st', 'Love coffee');
    await typeInto('Q-lt', 'Long story');
    await pick('Q-sc', 'Night');
    await pick('Q-mc', 'Grill');
    await pick('Q-mc', 'Till');
    await submit();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]![0]).toEqual({
      jobId: 'j1',
      resumeId: undefined,
      coverLetter: undefined,
      answers: [
        { questionId: 'yn', text: 'Yes' },
        { questionId: 'num', text: '4' },
        { questionId: 'dt', text: '2027-01-15' },
        { questionId: 'st', text: 'Love coffee' },
        { questionId: 'lt', text: 'Long story' },
        { questionId: 'sc', choices: ['Night'] },
        { questionId: 'mc', choices: ['Grill', 'Till'] },
      ],
    });
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it('YES_NO "No" is the text "No", never a choice', async () => {
    await render([q({ id: 'yn', type: 'YES_NO' })]);
    await pick('Q-yn', 'No');
    await submit();
    expect(apply.mock.calls[0]![0].answers).toEqual([{ questionId: 'yn', text: 'No' }]);
  });

  it('a question left unanswered (optional) is omitted, not sent empty', async () => {
    await render([q({ id: 'st', type: 'SHORT_TEXT' }), q({ id: 'sc', type: 'SINGLE_CHOICE', options: ['A'] }), q({ id: 'yn', type: 'YES_NO' })]);
    await submit();
    expect(apply.mock.calls[0]![0].answers).toEqual([]);
  });

  it('a blank (whitespace-only) text answer is omitted', async () => {
    await render([q({ id: 'st', type: 'SHORT_TEXT' })]);
    await typeInto('Q-st', '   ');
    await submit();
    expect(apply.mock.calls[0]![0].answers).toEqual([]);
  });

  it('a single choice replaces the previous pick; a multiple choice can be un-ticked', async () => {
    await render([q({ id: 'sc', type: 'SINGLE_CHOICE', options: ['Day', 'Night'] }), q({ id: 'mc', type: 'MULTIPLE_CHOICE', options: ['Grill', 'Bar'] })]);
    await pick('Q-sc', 'Day');
    await pick('Q-sc', 'Night');
    await pick('Q-mc', 'Grill');
    await pick('Q-mc', 'Bar');
    await pick('Q-mc', 'Grill');
    await submit();
    expect(apply.mock.calls[0]![0].answers).toEqual([
      { questionId: 'sc', choices: ['Night'] },
      { questionId: 'mc', choices: ['Bar'] },
    ]);
  });
});

describe('ApplyForm required questions', () => {
  it.each([
    ['YES_NO', null],
    ['NUMBER', null],
    ['DATE', null],
    ['SHORT_TEXT', null],
    ['LONG_TEXT', null],
    ['SINGLE_CHOICE', ['A', 'B']],
    ['MULTIPLE_CHOICE', ['A', 'B']],
  ] as const)('an unanswered required %s blocks the submit', async (type, options) => {
    await render([q({ id: 'r', type, required: true, options: options ? [...options] : null })]);
    await submit();
    expect(text()).toContain('Please answer all required questions before submitting.');
    expect(apply).not.toHaveBeenCalled();
  });

  it('an answered required question lets the submit through', async () => {
    await render([q({ id: 'r', type: 'YES_NO', required: true })]);
    await pick('Q-r', 'Yes');
    await submit();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('a whitespace-only required text answer still counts as unanswered', async () => {
    await render([q({ id: 'r', type: 'SHORT_TEXT', required: true })]);
    await typeInto('Q-r', '   ');
    await submit();
    expect(text()).toContain('Please answer all required questions before submitting.');
    expect(apply).not.toHaveBeenCalled();
  });

  it('a required multiple choice with every box un-ticked is unanswered', async () => {
    await render([q({ id: 'r', type: 'MULTIPLE_CHOICE', required: true, options: ['A', 'B'] })]);
    await pick('Q-r', 'A');
    await pick('Q-r', 'A');
    await submit();
    expect(apply).not.toHaveBeenCalled();
  });
});
