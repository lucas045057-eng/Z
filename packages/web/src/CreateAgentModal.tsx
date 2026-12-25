import { useEffect, useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import type { Agent, CreateAgentInput, DetectedProvider, Skill } from '@z/shared';
import { errorText, post } from './api';
import { getPendingProviders, getProvidersCache, requestProviders } from './providerCache';
import { agentToolLabel, Avatar, CopyButton, Modal } from './ui';
import { AgentForm } from './AgentForm';

interface CreateProps {
  agents?: Agent[];
  skills?: Skill[];
  onClose: () => void;
  onCreated: (agent: Agent) => void;
}

function defaults({ providerId, adapterType, wslDistro, avatar }: DetectedProvider) {
  const adapterConfig = { providerId, ...(wslDistro && { wslDistro }) };
  return { providerId, adapterType, adapterConfig, avatar, displayName: agentToolLabel({ adapterType, adapterConfig }) };
}

function ProviderRow({ provider, onChoose }: {
  provider: DetectedProvider;
  onChoose: (provider: DetectedProvider) => void;
}) {
  const { avatar, status, summary, version, loginCommand, installCommand } = provider;
  const login = status === 'needs_login';
  const command = login ? loginCommand : installCommand;
  const title = <span className="provider-title">
    <strong>{defaults(provider).displayName}</strong>
    {version && <small className="provider-version" title={version}>
      {version.match(/\d+(?:\.\d+)+(?:[-+][\w.-]+)?/)?.[0] ?? version}
    </small>}
  </span>;
  const identity = <>
    <Avatar avatar={avatar} size={40} />
    <span className="provider-info">
      {title}
      {status !== 'not_installed' && <span className="provider-status">
        <i className="status-dot" aria-hidden="true" />{summary}
      </span>}
    </span>
  </>;

  if (status === 'ready') return <button className="provider-row provider-ready" type="button"
    onClick={() => onChoose(provider)}>
    {identity}<ArrowUpRight size={18} aria-hidden="true" />
  </button>;

  return <div className="provider-row">
    {identity}
    {login && <button type="button" className="provider-continue" onClick={() => onChoose(provider)}>仍要创建</button>}
    {command && <div className="provider-command">
      <code>{command}</code>
      <CopyButton text={command} label={login ? '复制登录命令' : '复制安装命令'} />
    </div>}
  </div>;
}

export function CreateAgentModal({ agents, skills, onClose, onCreated }: CreateProps) {
  const [providers, setProviders] = useState(getProvidersCache);
  const [request, setRequest] = useState(getPendingProviders);
  const [loadingError, setLoadingError] = useState('');
  const loading = !!request || (!providers && !loadingError);
  const [chosen, setChosen] = useState<DetectedProvider>();
  const [saving, setSaving] = useState(false);
  const [unsaved, setUnsaved] = useState(false);

  useEffect(() => {
    if (!loading) return;
    let active = true;
    (request ?? requestProviders())
      .then(rows => { if (active) setProviders(rows); })
      .catch(e => { if (active) setLoadingError(errorText(e)); })
      .finally(() => { if (active) setRequest(undefined); });
    return () => { active = false; };
  }, [loading, request]);

  async function create(input: CreateAgentInput) {
    setSaving(true);
    try {
      const { agent } = await post<{ agent: Agent }>('/api/agents', input);
      onCreated(agent);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  const installed = providers?.filter(row => row.status !== 'not_installed') ?? [];
  const missing = providers?.filter(row => row.status === 'not_installed' && row.runtimeEnv === 'native') ?? [];
  const row = (provider: DetectedProvider) =>
    <ProviderRow key={provider.key} provider={provider} onChoose={setChosen} />;

  return <Modal key={chosen?.key} title="新建 Agent" onClose={onClose} unsaved={unsaved} busy={saving}>
    {chosen
      ? <AgentForm initial={defaults(chosen)} agents={agents} skills={skills} onSave={create} onEdit={() => setUnsaved(true)}
          onBack={() => { setUnsaved(false); setChosen(undefined); }} />
      : <div className="provider-picker">
        <div className="provider-toolbar">
          <h3>选择本地 AI 工具</h3>
          <button type="button" className="btn" disabled={loading} onClick={() => {
            setLoadingError('');
            setRequest(requestProviders(true));
          }}>
            <RefreshCw size={15} aria-hidden="true" className={loading ? 'animate-spin' : undefined} />
            {loading ? '检测中…' : '刷新检测'}
          </button>
        </div>
        {loading && !providers && <p className="muted" role="status">正在检测本地工具…</p>}
        {loadingError && <p className="error" role="alert">{loadingError}</p>}
        {!loading && !loadingError && !installed.length && <p className="muted" role="status">
          未检测到本地工具。安装并登录后，请刷新检测。
        </p>}
        {installed.map(row)}
        {missing.length > 0 && <details open={!installed.length}>
          <summary>未安装的本地工具 ({missing.length})</summary>
          {missing.map(row)}
        </details>}
      </div>}
  </Modal>;
}
