import { StrictMode } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, expect, vi } from 'vitest';
import { AuthGate } from '../src/AuthGate';
import { api } from '../src/api';

const locked = { isLoopback: false, authenticated: false, requiresPin: true, lanEnabled: true };
const unlocked = { ...locked, authenticated: true, requiresPin: false };
function responses(...replies: Response[]) {
  const fetch = vi.fn(async () => replies.shift()!);
  vi.stubGlobal('fetch', fetch);
  render(<StrictMode><AuthGate>{() => <div>我的动态</div>}</AuthGate></StrictMode>);
  return fetch;
}

it('pairs exactly once before checking status and removes just the fragment from the current entry', async () => {
  history.replaceState(null, '', '/agents/7?from=qr#pairToken=abc%2B123');
  const fetch = responses(Response.json(unlocked), Response.json(unlocked));
  expect(await screen.findByText('我的动态')).toBeVisible();
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/auth/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ pairToken: 'abc+123' }),
  }));
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/auth/status', expect.anything());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(location.pathname + location.search + location.hash).toBe('/agents/7?from=qr');
});

it('recovers from expired pairing and an invalid PIN, accepts a leading zero and unlocks', async () => {
  history.replaceState(null, '', '/#pairToken=expired');
  const invalid = () => Response.json({ error: 'PIN 或配对令牌无效' }, { status: 401 });
  const fetch = responses(invalid(), Response.json(locked), invalid(), Response.json(unlocked));
  const user = userEvent.setup();
  const pin = await screen.findByLabelText(/6 位 PIN/);
  expect(location.hash).toBe('');
  await user.type(pin, '123456');
  await user.click(screen.getByRole('button', { name: '解锁' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/PIN.*(有误|无效)/);
  expect(pin).toHaveAccessibleDescription(/PIN.*(有误|无效)/);
  expect(screen.queryByText('我的动态')).toBeNull();
  await user.clear(pin);
  expect(pin).not.toHaveAccessibleDescription();
  await user.type(pin, '012345');
  await user.click(screen.getByRole('button', { name: '解锁' }));
  expect(await screen.findByText('我的动态')).toBeVisible();
  expect(fetch).toHaveBeenLastCalledWith('/api/auth/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ pin: '012345' }),
  }));
});

it('shows a host-side explanation on 403', async () => {
  responses(Response.json({ error: '未开启局域网访问' }, { status: 403 }));
  expect(await screen.findByText(/电脑.*未开启局域网/)).toBeVisible();
});

it('keeps the authenticated tree mounted when an SSE reconnect status probe temporarily fails', async () => {
  responses(Response.json(unlocked), Response.json({}, { status: 503 }));
  const original = await screen.findByText('我的动态');
  await act(async () => { window.dispatchEvent(new Event('z:reauth')); });
  expect(original).toBeInTheDocument();
});

it('rechecks status and removes private views when an API session expires', async () => {
  responses(Response.json(unlocked), Response.json({ error: '请先登录' }, { status: 401 }), Response.json(locked));
  await screen.findByText('我的动态');
  await expect(api('/api/settings')).rejects.toThrow('请先登录');
  await waitFor(() => expect(screen.queryByText('我的动态')).toBeNull());
  expect(await screen.findByLabelText(/6 位 PIN/)).toBeVisible();
});

it('shows rate-limit feedback on 429 PIN submit and still allows unlocking afterwards', async () => {
  const rateLimited = Response.json({ error: '尝试次数过多，请 60 秒后再试', code: 'LOGIN_RATE_LIMITED' }, { status: 429 });
  const fetch = responses(Response.json(locked), rateLimited, Response.json(unlocked));
  const user = userEvent.setup();
  const pin = await screen.findByLabelText(/6 位 PIN/);
  await user.type(pin, '123456');
  await user.click(screen.getByRole('button', { name: '解锁' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('尝试次数过多，请 60 秒后再试');
  expect(pin).toHaveAccessibleDescription('尝试次数过多，请 60 秒后再试');
  expect(screen.queryByText('我的动态')).toBeNull();
  await user.clear(pin);
  await user.type(pin, '012345');
  await user.click(screen.getByRole('button', { name: '解锁' }));
  expect(await screen.findByText('我的动态')).toBeVisible();
  expect(fetch).toHaveBeenLastCalledWith('/api/auth/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ pin: '012345' }),
  }));
});

it('shows rate-limit feedback instead of expired-code copy when pairing returns 429', async () => {
  history.replaceState(null, '', '/#pairToken=abc');
  const rateLimited = Response.json({ error: '尝试次数过多，请 60 秒后再试', code: 'LOGIN_RATE_LIMITED' }, { status: 429 });
  responses(rateLimited, Response.json(locked));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('尝试次数过多，请 60 秒后再试');
  expect(alert).not.toHaveTextContent('配对码已失效');
  expect(screen.getByLabelText(/6 位 PIN/)).toHaveAccessibleDescription('尝试次数过多，请 60 秒后再试');
  expect(location.hash).toBe('');
  expect(screen.queryByText('我的动态')).toBeNull();
});
