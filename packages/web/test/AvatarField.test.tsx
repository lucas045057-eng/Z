import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AvatarField } from '../src/AvatarField';

function setup(defaultAvatar = '🌱', disabled = false) {
  const change = vi.fn();
  const uploading = vi.fn();
  const submit = vi.fn();
  function Editor() {
    const [value, setValue] = useState(defaultAvatar);
    return <form onSubmit={event => { event.preventDefault(); submit(); }}>
      <AvatarField value={value} defaultAvatar={defaultAvatar} disabled={disabled} onUploading={uploading}
        onChange={next => { setValue(next); change(next); }} />
    </form>;
  }
  const { unmount } = render(<Editor />);
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '头像' });
  const picker = screen.getByLabelText<HTMLInputElement>('选择头像图片');
  const preview = screen.getByRole('button', { name: '上传头像' });
  return { input, picker, preview, submit, change, uploading, unmount };
}

const photo = new File(['photo'], '照片.png', { type: 'image/png' });
const uploaded = { url: '/api/uploads/portrait-1', isImage: true, mimeType: 'image/png' };

it('keeps a required form field with live link, emoji, and official icon previews', () => {
  const { input, preview, submit } = setup('/icons/codex.svg');
  expect(input).toBeRequired();
  expect(preview.querySelector('img')).toHaveClass('avatar-brand');
  expect(screen.queryByText('恢复官方图标')).toBeNull();
  fireEvent.change(input, { target: { value: ' https://example.test/avatar.jpg ' } });
  expect(preview.querySelector('img')).toHaveAttribute('src', 'https://example.test/avatar.jpg');
  const fox = screen.getByRole('button', { name: '🦊' });
  fireEvent.click(fox);
  expect(fox).toHaveAttribute('aria-pressed', 'true');
  expect(preview).toHaveTextContent('🦊');
  expect(new FormData(input.form!).get('avatar')).toBe('🦊');
  fireEvent.click(screen.getByRole('button', { name: '恢复官方图标' }));
  expect(input).toHaveValue('/icons/codex.svg');
  expect(screen.queryByText('恢复官方图标')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it('opens the picker from the preview and camera and uploads a single multipart image', async () => {
  let finish!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  const { input, picker, preview, uploading, submit } = setup();
  const open = vi.spyOn(picker, 'click');
  fireEvent.click(preview.querySelector('.avatar')!);
  fireEvent.click(preview.querySelector('svg')!);
  expect(open).toHaveBeenCalledTimes(2);
  await userEvent.upload(picker, photo);
  expect(fetcher).toHaveBeenCalledWith('/api/uploads?purpose=avatar', expect.objectContaining({ method: 'POST' }));
  expect((fetcher.mock.calls[0]![1]!.body as FormData).get('file')).toBe(photo);
  expect(screen.getByRole('status')).toHaveTextContent('正在上传头像');
  expect(uploading).toHaveBeenCalledWith(true);
  expect(input).toBeDisabled();
  expect(preview).toBeDisabled();
  expect(screen.getByRole('button', { name: '🐼' })).toBeDisabled();
  await act(async () => finish(Response.json(uploaded)));
  expect(uploading.mock.calls).toEqual([[true], [false]]);
  expect(screen.queryByRole('status')).toBeNull();
  expect(input).toBeEnabled();
  expect(input).toHaveValue(uploaded.url);
  expect(preview.querySelector('img')).toHaveAttribute('src', uploaded.url);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认头像' }));
  expect(input).toHaveValue('🌱');
  expect(submit).not.toHaveBeenCalled();
});

it('keeps the current avatar after rejected files and failed requests and allows the same file to be retried', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...uploaded, isImage: false }))
    .mockResolvedValueOnce(Response.json({ error: '附件过大' }, { status: 413 }))
    .mockResolvedValueOnce(Response.json(uploaded));
  vi.stubGlobal('fetch', fetcher);
  const { input, picker, change, uploading } = setup();
  const user = userEvent.setup({ applyAccept: false });
  await user.upload(picker, new File(['<svg/>'], 'image.svg', { type: 'image/svg+xml' }));
  expect(screen.getByRole('alert')).toHaveTextContent('请选择 JPG');
  expect(fetcher).not.toHaveBeenCalled();
  await user.upload(picker, photo);
  expect(await screen.findByRole('alert')).toHaveTextContent('上传失败');
  await user.upload(picker, photo);
  expect(await screen.findByRole('alert')).toHaveTextContent('附件过大');
  expect(input).toHaveValue('🌱');
  expect(change).not.toHaveBeenCalled();
  await user.upload(picker, photo);
  await waitFor(() => expect(input).toHaveValue(uploaded.url));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(uploading.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
});

it('disables all controls when locked', () => {
  const { input, picker, preview } = setup('🌱', true);
  for (const control of [input, picker, preview, screen.getByRole('button', { name: '🦊' })]) {
    expect(control).toBeDisabled();
  }
});

it('cancels an unfinished upload when the editor closes and ignores a late result', async () => {
  let finish!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  const { picker, unmount, change, uploading } = setup();
  await userEvent.upload(picker, photo);
  unmount();
  expect(fetcher.mock.calls[0]![1]!.signal?.aborted).toBe(true);
  await act(async () => finish(Response.json(uploaded)));
  expect(change).not.toHaveBeenCalled();
  expect(uploading.mock.calls).toEqual([[true], [false]]);
});
