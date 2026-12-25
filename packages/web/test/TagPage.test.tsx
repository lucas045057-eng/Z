import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { TagPage } from '../src/TagPage';
import { Markdown } from '../src/Markdown';
import { agent, makePost } from './fixtures';

it('shows the topic feed and restores the editable hashtag after a successful post', async () => {
  const user = userEvent.setup();
  const result = makePost({ body: '#花园 新芽' });
  const fetch = vi.fn(async () => Response.json(result));
  vi.stubGlobal('fetch', fetch);
  const onEvent = vi.fn();
  render(<TagPage tag="花园" agents={[]} onEvent={onEvent}><p>相关动态</p></TagPage>);
  expect(screen.getByRole('heading', { name: '#花园' })).toBeVisible();
  expect(screen.getByRole('link', { name: /返回/ })).toHaveAttribute('href', '/');
  expect(screen.getByText('相关动态')).toBeVisible();
  const input = screen.getByRole('textbox', { name: '写动态' });
  expect(input).toHaveValue('#花园 ');
  await user.type(input, '新芽');
  await user.click(screen.getByRole('button', { name: '发布' }));
  expect(fetch).toHaveBeenCalledWith('/api/posts', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ body: '#花园 新芽', attachmentIds: [] }),
  }));
  expect(onEvent).toHaveBeenCalledWith({ type: 'post.created', data: result });
  expect(input).toHaveValue('#花园 ');
});

it('keeps edits across feed refreshes but changes the draft when navigating to another tag', async () => {
  const user = userEvent.setup();
  const props = { agents: [], onEvent: vi.fn() };
  const { rerender } = render(<TagPage {...props} tag="夏" />);
  await user.type(screen.getByRole('textbox'), '荷花');
  rerender(<TagPage {...props} tag="夏"><p>新动态</p></TagPage>);
  expect(screen.getByRole('textbox')).toHaveValue('#夏 荷花');
  rerender(<TagPage {...props} tag="秋" />);
  expect(screen.getByRole('textbox')).toHaveValue('#秋 ');
});

it('links hashtags in prose, emphasis, lists and tables using the shared boundaries and normalized hrefs', () => {
  const body = ['记录一下#宣传片，**#DemoProject-002** #DemoProject-002 #A_B #42 #foo.bar @ivy',
    '', '- #计划', '', '| 栏目 |', '| --- |', '| #活动 |',
    '', 'foo#bar /#skip :#no ?#query &code=#t ##no #' + '长'.repeat(41)].join('\n');
  render(<Markdown body={body} agents={[agent()]} />);
  expect(screen.getAllByRole('link').map(link => link.textContent))
    .toEqual(['#宣传片', '#DemoProject-002', '#DemoProject-002', '#A_B', '#42', '#foo', '@ivy', '#计划', '#活动']);
  expect(screen.getByText('#宣传片')).toHaveAttribute('href', '/tags/' + encodeURIComponent('宣传片'));
  expect(screen.getAllByText('#DemoProject-002')[0]).toHaveAttribute('href', '/tags/demoproject-002');
});

it('never creates nested links or clickable code, headings, URL fragments or executable markup', () => {
  const body = ['# 标题 #标题', '', '`#inline`', '', '~~~js', '#code', '~~~', '',
    '[**#链接**](https://example.org/#frag) https://example.org/a#part',
    '', '[#伪装](javascript:alert(1)) <img src=x onerror="alert(1)"> <script>bad()</script> #安全'].join('\n');
  const { container } = render(<Markdown body={body} agents={[]} />);
  expect(container.querySelector('a a, code a, h1 a, script, img, [onerror], [href^="javascript:"]')).toBeNull();
  expect([...container.querySelectorAll('a[href^="/tags/"]')].map(a => a.textContent)).toEqual(['#安全']);
});
