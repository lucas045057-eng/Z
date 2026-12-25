import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { Todo } from '@z/shared';
import { TodoPanel } from '../src/TodoPanel';

function List() {
  const [items, setItems] = useState<Todo[]>([]);
  return <TodoPanel items={items} loading={false} retry={vi.fn()} onEvent={event => {
    if (event.type === 'todos.updated') setItems(event.data);
  }} />;
}

it('adds, edits, completes, restores and deletes a todo after confirmation', async () => {
  const user = userEvent.setup();
  const task = { id: 'task-1', text: '整理需求', done: false };
  const edited = { ...task, text: '整理需求文档' };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json([task]))
    .mockResolvedValueOnce(Response.json([edited]))
    .mockResolvedValueOnce(Response.json([{ ...edited, done: true }]))
    .mockResolvedValueOnce(Response.json([edited]))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal('fetch', request);
  render(<List />);
  const input = screen.getByLabelText('新待办事项');
  await user.type(input, '  {Enter}');
  expect(request).not.toHaveBeenCalled();
  await user.type(input, '整理需求 {Enter}');
  expect(request).toHaveBeenCalledWith('/api/todos', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ text: task.text }),
  }));
  expect(input).toHaveValue('');
  await user.click(await screen.findByText(task.text));
  await user.type(screen.getByLabelText('编辑待办'), '文档{Enter}');
  expect(request).toHaveBeenLastCalledWith('/api/todos/task-1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ text: edited.text }),
  }));
  const check = () => screen.getByRole('checkbox', { name: edited.text });
  await user.click(check());
  expect(request).toHaveBeenLastCalledWith('/api/todos/task-1', expect.objectContaining({ body: '{"done":true}' }));
  await user.click(screen.getByText('已完成 1'));
  expect(check()).toBeChecked();
  await user.click(check());
  expect(check()).not.toBeChecked();
  expect(screen.queryByText('已完成 1')).toBeNull();
  const remove = () => screen.getByRole('button', { name: '删除 ' + edited.text });
  await user.click(remove());
  await user.click(screen.getByText('取消'));
  expect(request).toHaveBeenCalledTimes(4);
  await user.click(remove());
  await user.click(screen.getByText('确认删除'));
  expect(request).toHaveBeenLastCalledWith('/api/todos/task-1', { method: 'DELETE' });
  expect(screen.queryByText(edited.text)).toBeNull();
});

it('keeps the input on failure and ignores a delayed response after a newer streamed list', async () => {
  const user = userEvent.setup();
  let finish!: (value: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const request = vi.fn().mockResolvedValueOnce(Response.json({ error: '保存失败' }, { status: 500 }))
    .mockReturnValueOnce(delayed);
  vi.stubGlobal('fetch', request);
  const props = { onEvent: vi.fn(), loading: false, retry: vi.fn() };
  const { rerender } = render(<TodoPanel {...props} items={[]} />);
  const input = screen.getByLabelText('新待办事项');
  await user.type(input, '校对{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent('保存失败');
  expect(input).toHaveValue('校对');
  await user.click(screen.getByRole('button', { name: '添加待办' }));
  expect(screen.getByRole('button', { name: '添加待办' })).toBeDisabled();
  const item = { id: 'a', text: '校对', done: false };
  rerender(<TodoPanel {...props} items={[{ ...item, text: '校对合同' }]} />);
  await act(async () => finish(Response.json([item])));
  await waitFor(() => expect(input).toHaveValue(''));
  expect(props.onEvent).not.toHaveBeenCalled();
  expect(screen.getByText('校对合同')).toBeVisible();
});
