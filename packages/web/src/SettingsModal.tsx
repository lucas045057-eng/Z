import { useEffect, useState, type FormEvent } from 'react';
import { Check, RefreshCw, Smartphone, UserRound } from 'lucide-react';
import type { AppSettingsPublic, LanStatus } from '@z/shared';
import { api, errorText, patch, post } from './api';
import { CopyButton, Modal } from './ui';
import { AvatarField } from './AvatarField';
import './settings.css';

interface SettingsProps {
  isLoopback: boolean;
  settings: AppSettingsPublic;
  onSettings: (next: AppSettingsPublic) => void;
  onClose: () => void;
}

// Keep loopback-only credentials out of the feed's shared settings state.
function publicSettings({ humanProfile, autonomous, serverPort, lanEnabled }: AppSettingsPublic) {
  return { humanProfile, autonomous, serverPort, lanEnabled };
}

export function SettingsModal({ isLoopback, settings, onSettings, onClose }: SettingsProps) {
  const [name, setName] = useState(settings.humanProfile.displayName);
  const [avatar, setAvatar] = useState(settings.humanProfile.avatar);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    if (saving || uploading || !name.trim() || !avatar.trim()) return;
    setSaving(true);
    setError('');
    try {
      const humanProfile = { displayName: name.trim(), avatar: avatar.trim() };
      const next = await patch<AppSettingsPublic>('/api/settings', { humanProfile });
      onSettings(publicSettings(next));
      setName(next.humanProfile.displayName);
      setAvatar(next.humanProfile.avatar);
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  const unsaved = !saved && (name !== settings.humanProfile.displayName || avatar !== settings.humanProfile.avatar);
  return <Modal title="设置" onClose={onClose} busy={saving} unsaved={unsaved || uploading}>
    <form className="settings-profile" onSubmit={saveProfile} onChange={() => setSaved(false)}>
      <h3><UserRound size={18} />我的资料</h3>
      <AvatarField value={avatar} defaultAvatar="🌱" disabled={saving} onUploading={setUploading}
        onChange={value => { setAvatar(value); setSaved(false); setError(''); }} />
      <label className="field">显示名称
        <input value={name} required disabled={saving} onChange={e => setName(e.target.value)} />
      </label>
      <div className="settings-actions">
        {error && <span className="error" role="alert">{error}</span>}
        {saved && <span role="status"><Check size={16} />已保存</span>}
        <button className="btn primary" disabled={saving || uploading || saved || !name.trim() || !avatar.trim()}>
          {saving ? '正在保存…' : '保存资料'}
        </button>
      </div>
    </form>
    <section className="settings-lan">
      <h3><Smartphone size={18} />局域网访问</h3>
      {isLoopback
        ? <LocalAccess initiallyEnabled={settings.lanEnabled} onSettings={onSettings} />
        : <p className="muted">仅在电脑本机可修改局域网设置与查看二维码</p>}
    </section>
  </Modal>;
}

function LocalAccess({ initiallyEnabled, onSettings }: {
  initiallyEnabled: boolean; onSettings: SettingsProps['onSettings'];
}) {
  const [enabled, setEnabled] = useState(initiallyEnabled);
  const [pin, setPin] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setEnabled(initiallyEnabled);
    if (!initiallyEnabled) setPin(undefined);
  }, [initiallyEnabled]);

  async function change(action: 'toggle' | 'reset') {
    setBusy(true);
    setError('');
    try {
      const next = action === 'reset'
        ? await post<AppSettingsPublic>('/api/settings/lan/reset-pin')
        : await post<AppSettingsPublic>('/api/settings/lan', { enabled: !enabled });
      setEnabled(next.lanEnabled);
      setPin(next.lanEnabled ? next.lanPinPlain : undefined);
      onSettings(publicSettings(next));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" className="settings-switch" role="switch" aria-checked={enabled}
      disabled={busy} onClick={() => change('toggle')}>
      开启局域网访问<span aria-hidden="true" />
    </button>
    {error && <p className="error" role="alert">{error}</p>}
    {enabled ? <>
      <Pairing key={pin} initialPin={pin} />
      <div className="settings-reset">
        <span className="muted">重置后，已配对的设备需要重新登录。</span>
        <button className="btn" disabled={busy} onClick={() => change('reset')}>
          <RefreshCw size={15} />重置 PIN 与配对码
        </button>
      </div>
    </> : <p className="muted">开启后，可用同一网络下的手机扫码访问 Z。请只在可信网络中开启。</p>}
  </>;
}

function Pairing({ initialPin }: { initialPin?: string }) {
  const [pin, setPin] = useState(initialPin);
  const [lan, setLan] = useState<LanStatus>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setError('');
      setLan(undefined);
      // settings.updated broadcasts deliberately omit the PIN.
      if (!initialPin) {
        const current = await api<AppSettingsPublic>('/api/settings', { signal });
        if (signal.aborted) return;
        if (!current.lanEnabled) throw new Error('局域网访问已关闭');
        setPin(current.lanPinPlain);
      }
      const status = await api<LanStatus>('/api/settings/lan/qr', { signal });
      if (!signal.aborted) setLan(status);
    }
    load().catch(e => { if (!signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [initialPin, attempt]);

  return <div className="settings-pairing">
    {lan?.enabled && lan.qrDataUrl && <img src={lan.qrDataUrl} alt="手机配对二维码" width="164" height="164" />}
    <div className="settings-details">
      {lan?.enabled && lan.url && <>
        <p>手机连上同一网络后，扫码打开 Z，或在浏览器中输入下方地址。</p>
        <div><span>{lan.url}</span><CopyButton text={lan.url} label="复制地址" /></div>
      </>}
      {error || (lan && !lan.url) ? <div>
        {error ? <span className="error" role="alert">{error}</span>
          : <span>未检测到局域网地址，请检查电脑的网络连接。</span>}
        <button className="btn" onClick={() => setAttempt(n => n + 1)}>重试</button>
      </div> : !lan && <p role="status">正在获取配对信息…</p>}
      {pin && <div><span>PIN <strong>{pin}</strong></span><CopyButton text={pin} label="复制 PIN" /></div>}
    </div>
  </div>;
}
