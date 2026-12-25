import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { inferProviderId, type AdapterType, type ProviderId, type PublicAdapterConfig, type RuntimeStatus } from '@z/shared';

const toolNames: Record<ProviderId, string> = {
  claude_code: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity',
  kimi_code: 'Kimi Code', codebuddy: 'CodeBuddy', pi: 'Pi',
};

export function providerIconPath(providerId: ProviderId): string {
  return '/icons/' + providerId + '.svg';
}

export function agentToolLabel(agent: { adapterType: AdapterType; adapterConfig?: PublicAdapterConfig }) {
  const id = inferProviderId(agent);
  const name = id ? toolNames[id] : '本地工具';
  const distro = agent.adapterConfig?.wslDistro;
  return distro ? name + ' · WSL ' + distro : name;
}

export function Brand() {
  return <span className="brand">
    <img src="/app-icon.svg" alt="" width="38" height="38" />
    <span className="sr-only">Z</span>
  </span>;
}

type Exit = () => void;
const RequestExit = createContext<(exit: Exit) => void>(exit => exit());

export function ModalExit({ onExit, className, children }: { onExit: Exit; className: string; children: ReactNode }) {
  const request = useContext(RequestExit);
  return <button type="button" className={className} onClick={() => request(onExit)}>{children}</button>;
}

interface ModalProps {
  title: string;
  onClose: Exit;
  children: ReactNode;
  unsaved?: boolean;
  busy?: boolean;
  dismissOnBackdrop?: boolean;
}

export function Modal({ title, onClose, children, unsaved, busy, dismissOnBackdrop }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const backdrop = useRef(false);
  const [discard, setDiscard] = useState<Exit>();
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    // Native dialogs otherwise give the first Enter keypress to the close button.
    heading.current?.focus({ preventScroll: true });
    return () => dialog.close?.();
  }, []);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  function request(exit: Exit) {
    if (busy || discard) return;
    if (unsaved) setDiscard(() => exit);
    else exit();
  }
  const keepEditing = () => setDiscard(undefined);
  return <dialog ref={ref} aria-labelledby={id} className="modal" onCancel={event => {
    // A file chooser or a nested dialog can dispatch its own cancel event.
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    request(onClose);
  }} onPointerDown={event => {
    backdrop.current = event.target === event.currentTarget;
  }} onPointerUp={event => {
    backdrop.current &&= event.target === event.currentTarget;
  }} onClick={event => {
    if (dismissOnBackdrop && backdrop.current && event.target === event.currentTarget) request(onClose);
    backdrop.current = false;
  }}>
    <div>
      <header>
        <h2 ref={heading} id={id} tabIndex={-1}>{title}</h2>
        <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={() => request(onClose)}><X size={20} /></button>
      </header>
      <div className="modal-body"><RequestExit.Provider value={request}>{children}</RequestExit.Provider></div>
    </div>
    {discard && <Modal title="放弃未保存的修改？" onClose={keepEditing}>
      <div className="flex justify-end gap-3">
        <button type="button" className="btn" onClick={keepEditing}>继续编辑</button>
        <button type="button" className="btn danger" onClick={() => { keepEditing(); discard(); }}>放弃修改</button>
      </div>
    </Modal>}
  </dialog>;
}

export function Avatar({ avatar, size = 40 }: { avatar: string; size?: number }) {
  const style = { width: size, height: size, fontSize: Math.round(size * .54) };
  return <span className="avatar" style={style} aria-hidden="true">
    {/^\/icons\/[\w-]+\.svg$/.test(avatar) ? <img src={avatar} alt="" className="avatar-brand" />
      : /^\/api\/uploads\/[\w-]+$|^https?:\/\//i.test(avatar) ? <img src={avatar} alt="" referrerPolicy="no-referrer" />
      : Array.from(avatar).slice(0, 5).join('')}
  </span>;
}

export const statusNames = { idle: '空闲', running: '干活中', awaiting_approval: '等你确认', error: '出错' };
export function LiveAvatar({ avatar, size = 40, status }: { avatar: string; size?: number; status: RuntimeStatus }) {
  return <span className={'live-avatar ' + status}>
    <Avatar avatar={avatar} size={size} />
    <i className="status-dot" aria-label={statusNames[status]} />
  </span>;
}

export function Status({ status }: { status: RuntimeStatus }) {
  return <span className={'runtime ' + status}><i className="status-dot" />{statusNames[status]}{status === 'running' && '…'}</span>;
}

async function copyText(text: string, button: HTMLButtonElement) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  // LAN pages served over plain HTTP may lack the Clipboard API.
  const field = document.createElement('textarea');
  field.value = text;
  field.style.cssText = 'position:fixed;opacity:0;inset:0;pointer-events:none';
  (button.closest('dialog') ?? document.body).append(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw new Error();
  } finally {
    field.remove();
    button.focus();
  }
}

export function CopyButton({ text, label = '复制', iconOnly = false }: { text: string; label?: string; iconOnly?: boolean }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  return <>
    <button type="button" className={iconOnly ? 'icon-btn copy-icon' : 'btn copy-btn'}
      aria-label={iconOnly ? label : undefined} title={iconOnly ? label : undefined}
      onClick={async e => {
        try { await copyText(text, e.currentTarget); setFeedback('已复制'); }
        catch { setFeedback('请手动复制'); }
      }}>
      {feedback === '已复制' ? <Check size={15} /> : <Copy size={15} />}
      {!iconOnly && <span aria-live="polite">{feedback || label}</span>}
    </button>
    {iconOnly && <span className="copy-feedback" aria-live="polite">{feedback}</span>}
  </>;
}

export function relativeTime(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + '分钟前';
  const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (date.toDateString() === now.toDateString()) return Math.floor(minutes / 60) + '小时前';
  now.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) return '昨天 ' + clock;
  const year = date.getFullYear() === new Date().getFullYear() ? '' : date.getFullYear() + '年';
  return year + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + clock;
}

export function Timestamp({ iso, className }: { iso: string; className?: string }) {
  return <time dateTime={iso} title={new Date(iso).toLocaleString('zh-CN')} className={className}>
    {relativeTime(iso)}
  </time>;
}
