import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { PostComposer } from '../src/PostComposer';
import { agent, makePost, skill } from './fixtures';

const agents = [agent(), agent({ id: 'a2', handle: '晨报', displayName: '小报', lifecycleStatus: 'muted' }),
  agent({ id: 'a3', handle: 'old', displayName: '旧助手', lifecycleStatus: 'archived' })];

it('selects a skill by keyboard alongside a mention and updates the live recipient line', async () => {
  const user = userEvent.setup();
  const second = { ...skill, id: 's2', name: '写周报', slug: 'weekly-report', sourceMissing: true };
  render(<PostComposer agents={agents} skills={[skill, second]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '@ivy /');
  const list = screen.getByRole('listbox', { name: '选择要调用的技能包' });
  expect(input).toHaveAttribute('aria-controls', list.id);
  expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName(/代码审查.*\/review/);
  await user.keyboard('{ArrowDown}');
  const selected = screen.getByRole('option', { selected: true });
  expect(selected).toHaveAccessibleName(/写周报.*文件缺失/);
  expect(input).toHaveAttribute('aria-activedescendant', selected.id);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('@ivy /weekly-report ');
  expect(input).not.toHaveAttribute('aria-controls');
  expect(input).not.toHaveAttribute('aria-activedescendant');
  expect(screen.getByText('将通知 @ivy · 技能 /weekly-report')).toBeVisible();
});

it('keeps an exact slug ahead of longer substring matches when pressing Enter', async () => {
  const user = userEvent.setup();
  const other = { ...skill, id: 's2', name: '进阶审查', slug: 'code-review' };
  render(<PostComposer agents={agents} skills={[other, skill]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, '/REVIEW');
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('/review');
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('/review ');
});

it('does not promise a skill run for a comment without an Agent recipient', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} skills={[skill]} postId="mine" onEvent={vi.fn()} />);
  await user.type(screen.getByRole('textbox'), '/review ');
  expect(screen.getByText('仅评论 · 技能 /review')).toBeVisible();
});

it('opens the skill picker at the selection and completes a comment by description or name', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} skills={[skill]} onEvent={vi.fn()} postId="p1" replyTo="ivy" />);
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  await user.type(input, 'ABC后文');
  input.setSelectionRange(3, 3);
  await user.click(screen.getByRole('button', { name: '调用技能包' }));
  expect(input).toHaveValue('ABC /后文');
  expect(input).toHaveFocus();
  await user.keyboard('变更');
  expect(screen.getByRole('option')).toHaveAccessibleName(/检查代码变更/);
  await user.keyboard('{Backspace}{Backspace}审查');
  await user.click(screen.getByRole('option'));
  expect(input).toHaveValue('ABC /review 后文');
  expect(input.selectionStart).toBe('ABC /review '.length);
  expect(screen.getByText('将调用 /review')).toBeVisible();
});

it('ignores slashes in URLs, paths and code, including after a real invocation', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} skills={[skill]} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  for (const value of ['https://z.test/review', 'bin/review', '`/review', '~~~js\n/review']) {
    fireEvent.change(input, { target: { value } });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByText('仅私密备忘')).toBeVisible();
  }
  await user.clear(input);
  await user.type(input, '/REV');
  expect(screen.getByRole('option')).toHaveAccessibleName(/\/review/);
  await user.keyboard('{Enter}/REVIEW /x `/');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByText('仅私密备忘 · 技能 /review')).toBeVisible();
});

it('counts aliases once, suggests only the current handle and respects explicit mentions in replies', async () => {
  const user = userEvent.setup();
  const renamed = agent({ handleAliases: ['原名', '更早'] });
  const archived = agent({ ...agents[2], handleAliases: ['已归档'] });
  render(<PostComposer agents={[renamed, agents[1]!, archived]} postId="p1" replyTo="晨报" onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  expect(screen.getByText('将通知 @晨报')).toBeVisible();
  await user.type(input, '@原名');
  expect(screen.getByText('将通知 @ivy')).toBeVisible();
  expect(screen.getByRole('option')).toHaveAccessibleName(/@ivy/);
  await user.keyboard('{Enter}');
  expect(input).toHaveValue('@ivy ');
  await user.type(input, '@原名 @更早 @晨报 ');
  expect(screen.getByText('将通知 @ivy、@晨报')).toBeVisible();
  await user.clear(input);
  await user.type(input, '@已归档');
  expect(screen.getByText('仅评论')).toBeVisible();
  expect(screen.queryByRole('option')).toBeNull();
});

it('prioritizes list members without excluding other agents or revealing archived members', async () => {
  const user = userEvent.setup();
  const props = { agents, onEvent: vi.fn() };
  const { rerender } = render(<PostComposer {...props} priorityAgentIds={['a2', 'a3']} />);
  await user.type(screen.getByRole('textbox'), '@');
  const options = screen.getAllByRole('option');
  expect(options).toHaveLength(2);
  expect(options[0]).toHaveAccessibleName(/@晨报/);
  expect(options[1]).toHaveAccessibleName(/@ivy/);
  rerender(<PostComposer {...props} priorityAgentIds={['a1']} />);
  await user.keyboard('{Enter}');
  expect(screen.getByRole('textbox')).toHaveValue('@ivy ');
});

it('suggests only available agents, supports keyboard selection and posts the actual handle', async () => {
  const user = userEvent.setup();
  const result = makePost({ body: '@晨报 来一份' });
  const fetch = vi.fn(async () => Response.json(result));
  vi.stubGlobal('fetch', fetch);
  const onEvent = vi.fn();
  render(<PostComposer agents={agents} onEvent={onEvent} />);
  const input = screen.getByRole('textbox');
  expect(screen.getByText('仅私密备忘')).toBeVisible();
  await user.type(input, '@');
  expect(screen.getAllByRole('option')).toHaveLength(2);
  expect(screen.queryByText('旧助手')).toBeNull();
  await user.keyboard('{ArrowDown}{Enter}');
  expect(input).toHaveValue('@晨报 ');
  expect(screen.getByText('将通知 @晨报')).toBeVisible();
  await user.type(input, '来一份');
  await user.click(screen.getByRole('button', { name: '发布' }));
  expect(fetch).toHaveBeenCalledWith('/api/posts', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '@晨报 来一份', attachmentIds: [] }),
  }));
  expect(onEvent).toHaveBeenCalledWith({ type: 'post.created', data: result });
  expect(input).toHaveValue('');
});

it('inserts a clicked handle at the caret and leaves inline code and email private', async () => {
  const user = userEvent.setup();
  render(<PostComposer agents={agents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  await user.type(input, 'a@ivy `@晨报`');
  expect(screen.getByText('仅私密备忘')).toBeVisible();
  await user.type(input, ' 请@常');
  await user.click(screen.getByRole('option'));
  expect(input).toHaveValue('a@ivy `@晨报` 请@ivy ');
});

it('pastes, drops and removes files before posting the remaining attachment IDs', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn(async (path: string, options: RequestInit) => {
    if (path !== '/api/uploads') return Response.json(makePost());
    const file = (options.body as FormData).get('file') as File;
    return Response.json({ id: file.name, originalName: file.name, url: '/api/uploads/file', mimeType: file.type,
      isImage: file.type.startsWith('image/') });
  });
  vi.stubGlobal('fetch', fetch);
  render(<PostComposer agents={agents} onEvent={vi.fn()} />);
  const input = screen.getByRole('textbox');
  fireEvent.paste(input, { clipboardData: { files: [new File(['a'], '截图.png', { type: 'image/png' })] } });
  await screen.findByAltText('截图.png');
  fireEvent.drop(input, { dataTransfer: { files: [
    new File(['b'], '清单.txt'), new File(['<svg/>'], '图标.svg', { type: 'image/svg+xml' }),
  ] } });
  await screen.findByText('清单.txt');
  expect(await screen.findByText('图标.svg')).toBeVisible();
  expect(screen.queryByAltText('图标.svg')).toBeNull();
  await user.click(screen.getByRole('button', { name: '移除 图标.svg' }));
  await user.click(screen.getByRole('button', { name: '移除 截图.png' }));
  await user.click(screen.getByRole('button', { name: '发布' }));
  await waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/api/posts', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '', attachmentIds: ['清单.txt'] }),
  })));
});
