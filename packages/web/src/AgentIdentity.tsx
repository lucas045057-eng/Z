import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { availableAgentHandle, indexAgentHandles, inferProviderId, type Agent } from '@z/shared';
import { patch } from './api';
import { AgentTaskFields, useAgentTasks } from './AgentTaskFields';
import { AgentAutonomousFields, useAgentAutonomous } from './AgentAutonomousFields';
import { AvatarField } from './AvatarField';
import { Modal, ModalExit, providerIconPath } from './ui';
import { useCardAction } from './useCardAction';
import './agents.css';

export type IdentityDraft = Partial<Pick<Agent, 'displayName' | 'avatar' | 'bio'>>;

export function preventAgentSubmitOnEnter(event: KeyboardEvent<HTMLFormElement>) {
  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
    event.preventDefault();
  }
}

interface IdentityProps {
  agents?: Agent[];
  agent?: Agent;
  value: IdentityDraft;
  defaultAvatar: string;
  onChange: (fields: IdentityDraft) => void;
  onUploading: (pending: boolean) => void;
}

export function AgentIdentityFields({ agents = [], agent, value, defaultAvatar, onChange, onUploading }: IdentityProps) {
  const id = useId();
  const name = value.displayName?.trim();
  const handles = indexAgentHandles(agents.filter(other => other.id !== agent?.id));
  const handle = !name ? '' : agent?.displayName === name ? agent.handle
    : availableAgentHandle(name, candidate => handles.has(candidate));
  return <>
    <AvatarField value={value.avatar ?? defaultAvatar} defaultAvatar={defaultAvatar}
      onChange={avatar => onChange({ avatar })} onUploading={onUploading} />
    <div className="field">
      <div className="flex items-center justify-between gap-3">
        <label className="shrink-0" htmlFor={id}>Agent 名称</label>
        <span className="agent-handle-preview truncate" id={id + '-handle'} title={handle && '@' + handle}>
          {handle ? '@' + handle : '自动生成 @ 名称'}
        </span>
      </div>
      <input id={id} required name="displayName" value={value.displayName ?? ''} aria-describedby={id + '-handle'}
        placeholder="给 Agent 起个名字" onChange={e => onChange({ displayName: e.target.value })} />
      {agent && handle && handle !== agent.handle &&
        <small className="muted">改名后，原来的 @{agent.handle} 仍然有效。</small>}
    </div>
    <label className="field">简介
      <textarea name="bio" rows={2} value={value.bio ?? ''} placeholder="擅长什么，负责什么？"
        onChange={e => onChange({ bio: e.target.value })} />
    </label>
  </>;
}

interface EditorProps {
  agent: Agent;
  agents?: Agent[];
  onAgent: (agent: Agent) => void;
  onClose: () => void;
}

export function AgentProfileEditor({ agent, agents, onAgent, onClose }: EditorProps) {
  const { pending, error, execute } = useCardAction();
  const [uploading, setUploading] = useState(false);
  const [draft, setDraft] = useState<IdentityDraft>({});
  const tasks = useAgentTasks(agent);
  const autonomous = useAgentAutonomous(agent);
  const [validationError, setValidationError] = useState<string>();
  const provider = inferProviderId(agent);
  const value = { ...agent, ...draft };
  const changes: IdentityDraft = {};
  for (const key of ['displayName', 'avatar', 'bio'] as const) {
    if (draft[key] !== undefined && draft[key].trim() !== agent[key]) changes[key] = draft[key].trim();
  }
  const input = { ...changes, ...tasks.input, ...autonomous.input };
  const unsaved = Object.keys(input).length > 0;
  const canSave = !uploading && !pending && value.displayName.trim() && value.avatar.trim() && unsaved;
  function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    const invalid = tasks.validate() ?? autonomous.validate();
    setValidationError(invalid);
    if (invalid) return;
    void execute(async () => {
      onAgent(await patch<Agent>('/api/agents/' + encodeURIComponent(agent.id), input));
      autonomous.reset();
      onClose();
    });
  }
  return <Modal title="编辑 Agent 资料" onClose={onClose} busy={pending} unsaved={unsaved || uploading}>
    <form onSubmit={save} className="agent-form" onKeyDown={preventAgentSubmitOnEnter}
      onInvalid={() => setValidationError(tasks.validate() ?? autonomous.validate())}>
      <fieldset className="agent-stack" disabled={pending}>
        <AgentIdentityFields agent={agent} agents={agents} value={value} onUploading={setUploading}
          defaultAvatar={provider ? providerIconPath(provider) : '🤖'}
          onChange={fields => setDraft(current => ({ ...current, ...fields }))} />
        <AgentTaskFields value={tasks.value} archived={agent.lifecycleStatus === 'archived'}
          schedule={tasks.schedule} onScheduleChange={next => { tasks.changeSchedule(next); setValidationError(undefined); }}
          onChange={fields => { tasks.change(fields); setValidationError(undefined); }} />
        <AgentAutonomousFields value={autonomous.value} archived={agent.lifecycleStatus === 'archived'}
          onChange={fields => { autonomous.change(fields); setValidationError(undefined); }} />
        {(validationError || error) && <p className="error" role="alert">{validationError || error}</p>}
        <div className="flex justify-end gap-3">
          <ModalExit className="btn" onExit={onClose}>取消</ModalExit>
          <button className="btn primary" type="submit" disabled={!canSave}>{pending ? '保存中…' : '保存资料'}</button>
        </div>
      </fieldset>
    </form>
  </Modal>;
}
