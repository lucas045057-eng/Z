import { useEffect, useRef, useState } from 'react';
import type { ChatSummary } from '@z/shared';
import { ChevronRight, Plus, Search, X } from 'lucide-react';
import { agentNameMatcher } from './agentNames';
import { chatHref, Link } from './navigation';
import { agentToolLabel, LiveAvatar, Modal } from './ui';
import './new-chat.css';

interface NewChatDialogProps {
  chats: ChatSummary[];
  onClose: () => void;
  onCreate?: () => void;
}

export function NewChatDialog({ chats, onClose, onCreate }: NewChatDialogProps) {
  const input = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  useEffect(() => { input.current?.focus(); }, []);
  const matchesName = agentNameMatcher(search);
  const contacts = chats.filter(({ agent }) => agent.lifecycleStatus !== 'archived');
  const matches = contacts.filter(({ agent }) => matchesName(agent));
  return <Modal title="新聊天" onClose={onClose} dismissOnBackdrop>
    <div className="new-chat">
      <div className="search-input">
        <Search size={18} aria-hidden="true" />
        <input ref={input} type="search" aria-label="搜索 Agent 名称或账号" placeholder="搜索名称或账号"
          value={search} onChange={event => setSearch(event.target.value)} />
        {search && <button type="button" className="icon-btn" aria-label="清除搜索" onClick={() => {
          setSearch('');
          input.current?.focus();
        }}><X size={16} /></button>}
      </div>
      {matches.length ? <ul className="new-chat-list">
        {matches.map(({ agent }) => {
          const model = [agentToolLabel(agent), agent.adapterConfig.model].filter(Boolean).join(' · ');
          return <li key={agent.id}>
            <Link href={chatHref(agent.id)} onClick={onClose}>
              <LiveAvatar avatar={agent.avatar} status={agent.runtimeStatus} size={42} />
              <div className="min-w-0">
                <div className="new-chat-name">
                  <strong className="truncate">{agent.displayName}</strong>
                  <span className="truncate">@{agent.handle}</span>
                </div>
                <small className="truncate" title={model}>{model}</small>
              </div>
              <ChevronRight size={17} aria-hidden="true" />
            </Link>
          </li>;
        })}
      </ul> : <p role="status">{contacts.length ? '没有找到匹配的 Agent' : '还没有可以私聊的 Agent'}</p>}
      {onCreate && <button className="new-chat-create" type="button" onClick={() => {
        onClose();
        onCreate();
      }}><Plus size={17} aria-hidden="true" />新建 Agent</button>}
    </div>
  </Modal>;
}
