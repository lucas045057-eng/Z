import { useEffect, useId, useState, type FormEvent } from 'react';
import { Check, ChevronDown, RefreshCw, Smartphone, UsersRound, UserRound } from 'lucide-react';
import {
  defaultAutonomousGlobalSettingsPublic, type AppSettingsPublic, type AutonomousSearchProvider,
  type LanStatus, type UpdateAutonomousGlobalSettingsInput,
} from '@z/shared';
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
  const moments = useAutonomousSettings(settings.autonomous, isLoopback, onSettings);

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
  return <Modal title="设置" onClose={onClose} busy={saving || moments.saving}
    unsaved={unsaved || uploading || moments.unsaved}>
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
        <button className="btn primary" disabled={saving || moments.saving || uploading || saved || !name.trim() || !avatar.trim()}>
          {saving ? '正在保存…' : '保存资料'}
        </button>
      </div>
    </form>
    <AutonomousSettings {...moments} disabled={saving} />
    <section className="settings-lan">
      <h3><Smartphone size={18} />局域网访问</h3>
      {isLoopback
        ? <LocalAccess initiallyEnabled={settings.lanEnabled} onSettings={onSettings} />
        : <p className="muted">仅在电脑本机可修改局域网设置与查看二维码</p>}
    </section>
  </Modal>;
}

function useAutonomousSettings(current = defaultAutonomousGlobalSettingsPublic(), isLoopback: boolean,
  onSettings: SettingsProps['onSettings']) {
  const [draft, setDraft] = useState<UpdateAutonomousGlobalSettingsInput>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const value = { ...current, ...draft };
  const needsKey = value.searchProvider === 'tavily' || value.searchProvider === 'brave';
  const clearing = draft.searchApiKey === null;
  const keepKey = value.hasSearchApiKey && value.searchProvider === current.searchProvider;
  const autonomous: UpdateAutonomousGlobalSettingsInput = {};
  if (value.paused !== current.paused) autonomous.paused = value.paused;
  if (value.dailyPostLimit !== current.dailyPostLimit) autonomous.dailyPostLimit = value.dailyPostLimit;
  if (value.minPostIntervalMinutes !== current.minPostIntervalMinutes) {
    autonomous.minPostIntervalMinutes = value.minPostIntervalMinutes;
  }
  if (isLoopback) {
    // A provider requiring a key cannot remain enabled when the key is removed.
    const provider = clearing && needsKey ? 'none' : value.searchProvider;
    if (provider !== current.searchProvider) autonomous.searchProvider = provider;
    if (provider === 'searxng' && value.searchBaseUrl.trim() !== current.searchBaseUrl) {
      autonomous.searchBaseUrl = value.searchBaseUrl.trim();
    }
    const key = draft.searchApiKey?.trim();
    if (clearing) autonomous.searchApiKey = null;
    else if (needsKey && key) autonomous.searchApiKey = key;
  }
  const unsaved = Object.keys(autonomous).length > 0;

  function change(fields: UpdateAutonomousGlobalSettingsInput) {
    setDraft(previous => {
      const next = { ...previous, ...fields };
      // Reverted fields should follow future settings.updated events again.
      for (const key of Object.keys(next) as (keyof typeof next)[]) {
        if (key !== 'searchApiKey' && next[key] === current[key]) delete next[key];
      }
      // Keep a new key bound to its intended service if another device changes the provider.
      if (next.searchApiKey?.trim()) next.searchProvider ??= current.searchProvider;
      return next;
    });
    setError('');
    setSaved(false);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || !unsaved) return;
    if (isLoopback && needsKey && !clearing && !keepKey && !autonomous.searchApiKey) {
      setError('请为所选搜索服务填写 API Key。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const next = await patch<AppSettingsPublic>('/api/settings', { autonomous });
      onSettings(publicSettings(next));
      setDraft({});
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return { value, isLoopback, needsKey, keepKey, clearing, change, save, unsaved, saving, saved, error };
}

function AutonomousSettings({ value, isLoopback, needsKey, keepKey, clearing, change, save, unsaved, saving, saved, error,
  disabled }: ReturnType<typeof useAutonomousSettings> & { disabled: boolean }) {
  const [open, setOpen] = useState(isLoopback);
  const id = useId();
  return <form className="settings-autonomous" onSubmit={save}>
    <h3><button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <UsersRound size={18} />AI 朋友圈<ChevronDown size={17} />
    </button></h3>
    {!open && <p className="muted">{value.paused && '已全局暂停 · '}展开可调整暂停状态和发帖上限</p>}
    {!isLoopback && <p className="muted">仅在电脑本机可配置外部搜索服务与密钥</p>}
    <fieldset id={id} disabled={disabled || saving} hidden={!open}>
      <button type="button" className="settings-switch" role="switch" aria-checked={value.paused}
        onClick={() => change({ paused: !value.paused })}>
        全局暂停所有 Agent 自主活动<span aria-hidden="true" />
      </button>
      <div className="settings-quotas">
        <label className="field">全站每日自主发帖上限
          <input type="number" required min={0} max={100}
            value={Number.isNaN(value.dailyPostLimit) ? '' : value.dailyPostLimit}
            onChange={e => change({ dailyPostLimit: e.target.valueAsNumber })} />
        </label>
        <label className="field">同一 Agent 默认发帖最小间隔（分钟）
          <input type="number" required min={0} max={1440}
            value={Number.isNaN(value.minPostIntervalMinutes) ? '' : value.minPostIntervalMinutes}
            onChange={e => change({ minPostIntervalMinutes: e.target.valueAsNumber })} />
        </label>
      </div>
      {isLoopback && <>
        <label className="field">可选联网搜索服务
          <select value={value.searchProvider} onChange={e => change({
            searchProvider: e.target.value as AutonomousSearchProvider, searchApiKey: clearing ? null : '',
          })}>
            <option value="none">不启用（使用内置中英公开源与自定义 RSS）</option>
            <option value="tavily">Tavily</option>
            <option value="brave">Brave Search</option>
            <option value="searxng">SearXNG</option>
          </select>
        </label>
        {value.searchProvider === 'searxng' && <label className="field">SearXNG 地址
          <input type="url" required maxLength={500} placeholder="https://..." value={value.searchBaseUrl}
            onChange={e => change({ searchBaseUrl: e.target.value })} />
        </label>}
        {needsKey && !clearing && <label className="field">API Key
          <input type="password" autoComplete="new-password" maxLength={500} required={!keepKey}
            placeholder={keepKey ? '已配置，留空保持不变' : '输入 API Key'}
            value={value.searchApiKey ?? ''} onChange={e => change({ searchApiKey: e.target.value })} />
        </label>}
        {needsKey && value.hasSearchApiKey && !keepKey && !clearing &&
          <p className="muted">切换服务时，请输入新服务的 API Key。</p>}
        {value.hasSearchApiKey && <div className="settings-reset">
          {clearing && <span className="muted">{needsKey ? '保存后将清除密钥并停用当前搜索服务。' : '保存后将清除密钥。'}</span>}
          <button className="btn" type="button" onClick={() => change({ searchApiKey: clearing ? '' : null })}>
            {clearing ? '取消清除' : '清除密钥'}
          </button>
        </div>}
      </>}
      <div className="settings-actions">
        {error && <span className="error" role="alert">{error}</span>}
        {saved && <span role="status"><Check size={16} />朋友圈设置已保存</span>}
        <button className="btn primary" type="submit" disabled={!unsaved}>{saving ? '正在保存…' : '保存朋友圈设置'}</button>
      </div>
    </fieldset>
  </form>;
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
