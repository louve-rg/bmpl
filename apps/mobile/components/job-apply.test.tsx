import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const routes: Record<string, unknown> = {};
const posts: { path: string; body: Record<string, any> }[] = [];
let postError: Error | null = null;
const pushed: string[] = [];

vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      const r = routes[path];
      if (r instanceof Error) throw r;
      if (r === undefined) throw new Error(`unmocked GET ${path}`);
      return r;
    },
    post: async (path: string, body: Record<string, any>) => {
      posts.push({ path, body });
      if (postError) throw postError;
      return {};
    },
  },
}));

import { ApiError } from '../lib/http';
import { JobApplyPanel } from './job-apply';

const q = (o: Record<string, unknown>) => ({ id: 'q1', prompt: 'Question', type: 'SHORT_TEXT', required: false, options: null, ...o });
const job = (questions: unknown[] = [], o: Record<string, unknown> = {}) =>
  ({ id: 'j1', slug: 'barista', title: 'Barista', applicationMethod: 'INTERNAL', externalUrl: null, applicationEmail: null, questions, ...o }) as never;

beforeEach(() => {
  cleanup();
  for (const k of Object.keys(routes)) delete routes[k];
  posts.length = 0;
  pushed.length = 0;
  postError = null;
  routes['/job-seeker/applications'] = [];
});

async function open() {
  fireEvent.click(await screen.findByText('Apply now'));
  await screen.findByText('Submit application');
}
const submit = () => fireEvent.click(screen.getByText('Submit application'));

describe('how each question type is sent (mirrors web ApplyForm)', () => {
  it('YES_NO, NUMBER, DATE, SHORT_TEXT and LONG_TEXT go in `text`; only the two choice types go in `choices`', async () => {
    render(
      <JobApplyPanel
        job={job([
          q({ id: 'yn', prompt: 'Eligible?', type: 'YES_NO' }),
          q({ id: 'num', prompt: 'Years', type: 'NUMBER' }),
          q({ id: 'dt', prompt: 'Start', type: 'DATE' }),
          q({ id: 'st', prompt: 'Why', type: 'SHORT_TEXT' }),
          q({ id: 'lt', prompt: 'Story', type: 'LONG_TEXT' }),
          q({ id: 'sc', prompt: 'Shift', type: 'SINGLE_CHOICE', options: ['Day', 'Night'] }),
          q({ id: 'mc', prompt: 'Skills', type: 'MULTIPLE_CHOICE', options: ['Grill', 'Bar', 'Till'] }),
        ])}
      />,
    );
    await open();
    fireEvent.click(screen.getByLabelText('Yes'));
    fireEvent.change(screen.getByLabelText('Years'), { target: { value: ' 4 ' } });
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2027-01-15' } });
    fireEvent.change(screen.getByLabelText('Why'), { target: { value: 'Love coffee' } });
    fireEvent.change(screen.getByLabelText('Story'), { target: { value: 'Long story' } });
    fireEvent.click(screen.getByLabelText('Night'));
    fireEvent.click(screen.getByLabelText('Grill'));
    fireEvent.click(screen.getByLabelText('Till'));
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.path).toBe('/job-seeker/applications');
    expect(posts[0]!.body).toEqual({
      jobId: 'j1',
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
    expect(posts[0]!.body).not.toHaveProperty('resumeId');
    await screen.findByText('Application submitted.');
  });

  it('No is sent as the text "No", not as a choice', async () => {
    render(<JobApplyPanel job={job([q({ id: 'yn', prompt: 'Eligible?', type: 'YES_NO' })])} />);
    await open();
    fireEvent.click(screen.getByLabelText('No'));
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body.answers).toEqual([{ questionId: 'yn', text: 'No' }]);
  });

  it('a cover letter is sent trimmed, and omitted when empty', async () => {
    render(<JobApplyPanel job={job()} />);
    await open();
    fireEvent.change(screen.getByLabelText('Cover letter'), { target: { value: '  Hello  ' } });
    submit();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ jobId: 'j1', coverLetter: 'Hello', answers: [] });
  });
});

describe('required questions and server refusals', () => {
  it('an unanswered required question is caught before anything is sent', async () => {
    render(<JobApplyPanel job={job([q({ id: 'a', prompt: 'Must answer', required: true })])} />);
    await open();
    submit();
    await screen.findByText('Please answer all required questions before submitting.');
    expect(posts).toHaveLength(0);
  });

  it('the server refusal for a required question is shown, not swallowed', async () => {
    postError = new ApiError('server', 'Please answer: "Must answer"', 400);
    render(<JobApplyPanel job={job([q({ id: 'a', prompt: 'Must answer', required: false })])} />);
    await open();
    submit();
    await screen.findByText('Please answer: "Must answer"');
    expect(screen.queryByText('Application submitted.')).toBeNull();
  });

  it.each([
    [403, 'Your account cannot apply.'],
    [404, 'Job not found.'],
    [400, 'This job is not accepting on-platform applications.'],
    [400, 'The application deadline has passed.'],
  ])('%s is shown as its own message: %s', async (status, message) => {
    postError = new ApiError('server', message, status);
    render(<JobApplyPanel job={job()} />);
    await open();
    submit();
    await screen.findByText(message);
  });

  it('the duplicate-application 400 is its own message with a way to see the application', async () => {
    postError = new ApiError('server', 'You already have an active application for this job.', 400);
    render(<JobApplyPanel job={job()} />);
    await open();
    submit();
    await screen.findByText('You already have an active application for this job.');
    fireEvent.click(screen.getByText('See my applications'));
    expect(pushed).toEqual(['/belize-connect/applications']);
  });

  it('a generic 400 does not offer the duplicate shortcut', async () => {
    postError = new ApiError('server', 'The application deadline has passed.', 400);
    render(<JobApplyPanel job={job()} />);
    await open();
    submit();
    await screen.findByText('The application deadline has passed.');
    expect(screen.queryByText('See my applications')).toBeNull();
  });

  it('a lost connection says nothing was sent', async () => {
    postError = new ApiError('network', 'Network request failed');
    render(<JobApplyPanel job={job()} />);
    await open();
    submit();
    await screen.findByText(/not sent/);
  });
});

describe('already applied, withdrawn re-apply', () => {
  const app = (status: string) => ({ id: 'a1', jobSlug: 'barista', jobTitle: 'Barista', company: 'Cafe', status, submittedAt: '2026-01-01T00:00:00Z' });

  it('shows the live status instead of a second Apply', async () => {
    routes['/job-seeker/applications'] = [app('SUBMITTED')];
    render(<JobApplyPanel job={job()} />);
    await screen.findByText(/You applied: Submitted/);
    expect(screen.queryByText('Apply now')).toBeNull();
  });

  it('a WITHDRAWN application may re-apply', async () => {
    routes['/job-seeker/applications'] = [app('WITHDRAWN')];
    render(<JobApplyPanel job={job()} />);
    await screen.findByText('Apply now');
    expect(screen.queryByText(/You applied/)).toBeNull();
  });

  it('an applications lookup failure still offers Apply (the server refuses a duplicate)', async () => {
    routes['/job-seeker/applications'] = new ApiError('network', 'offline');
    render(<JobApplyPanel job={job()} />);
    await screen.findByText('Apply now');
  });
});

describe('other application methods', () => {
  it('offers no resume picker and no on-platform form for an external-site job', async () => {
    render(<JobApplyPanel job={job([], { applicationMethod: 'EXTERNAL_URL', externalUrl: 'https://example.com/apply' })} />);
    await screen.findByText('Apply on company site');
    expect(screen.queryByText('Apply now')).toBeNull();
    expect(document.body.textContent).not.toMatch(/résumé|resume/i);
  });
});
