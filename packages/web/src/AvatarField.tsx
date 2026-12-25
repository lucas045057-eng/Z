import { useEffect, useId, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import type { Attachment } from '@z/shared';
import { api, errorText } from './api';
import { Avatar } from './ui';
import './avatar-field.css';

interface AvatarFieldProps {
  value: string;
  onChange: (value: string) => void;
  onUploading: (pending: boolean) => void;
  defaultAvatar: string;
  disabled?: boolean;
}

const formats = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const formatError = '请选择 JPG、PNG、GIF 或 WebP 图片。';
const choices = ['🦊', '🐼', '🐳', '🌙'];

export function AvatarField({ value, onChange, onUploading, defaultAvatar, disabled }: AvatarFieldProps) {
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const locked = disabled || uploading;
  const preview = value.trim();

  useEffect(() => () => request.current?.abort(), []);

  function select(avatar: string) {
    setError('');
    onChange(avatar);
  }

  async function upload(file: File) {
    if (disabled || request.current) return;
    if (file.type && !formats.includes(file.type)) {
      setError(formatError);
      return;
    }
    const data = new FormData();
    data.append('file', file);
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setUploading(true);
    onUploading(true);
    try {
      const image = await api<Attachment>('/api/uploads?purpose=avatar', {
        method: 'POST', body: data, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (image.isImage !== true || !image.url || (image.mimeType && !formats.includes(image.mimeType))) {
        setError('头像上传失败。' + formatError);
        return;
      }
      select(image.url);
    } catch (e) {
      if (!controller.signal.aborted) setError('头像上传失败。' + errorText(e));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setUploading(false);
      onUploading(false);
    }
  }

  return <div className="field avatar-field">
    <div className="avatar-field-heading">
      <label htmlFor={id}>头像</label>
      {uploading ? <span role="status">正在上传头像…</span>
        : defaultAvatar && preview !== defaultAvatar &&
          <button type="button" disabled={disabled} onClick={() => select(defaultAvatar)}>
            {defaultAvatar.startsWith('/icons/') ? '恢复官方图标' : '恢复默认头像'}
          </button>}
    </div>
    <input ref={picker} hidden type="file" accept={formats.join(',')} aria-label="选择头像图片"
      disabled={locked} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void upload(file);
      }} />
    <div className="avatar-field-editor">
      <button type="button" className="avatar-field-picker" aria-label="上传头像" title="上传头像"
        disabled={locked} onClick={() => picker.current?.click()}>
        <Avatar avatar={preview || '🌱'} size={64} />
        <span><Camera size={14} aria-hidden="true" /></span>
      </button>
      <input id={id} required name="avatar" value={value} onChange={event => select(event.target.value)}
        disabled={locked} placeholder="表情、/icons/... 或图片地址" autoCapitalize="off" spellCheck={false} />
      <div className="avatar-field-options" role="group" aria-label="常用表情">
        {choices.map(emoji => <button key={emoji} type="button" disabled={locked} aria-pressed={preview === emoji}
          onClick={() => select(emoji)}>{emoji}</button>)}
      </div>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}
