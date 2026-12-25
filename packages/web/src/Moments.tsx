import { memo, useMemo } from 'react';
import type { AgentRun, SseEvent } from '@z/shared';
import { PostCard } from './PostCard';
import type { Garden } from './realtime';

const Moment = memo(PostCard);
const noLogs = {};

interface Props {
  state: Garden;
  activeRunsByPost: Record<string, AgentRun[]>;
  onEvent: (event: SseEvent) => void;
}

export default function Moments({ state, activeRunsByPost, onEvent }: Props) {
  const posts = useMemo(() => state.posts.map(item => {
    const activeRuns = activeRunsByPost[item.id];
    if (!activeRuns && !item.activeRuns.length) return item;
    return { ...item, activeRuns: activeRuns ?? [] };
  }), [state.posts, activeRunsByPost]);

  return posts.map(item => <Moment key={item.id} post={item} agents={state.agents} skills={state.skills}
    expandComments={state.view.postId === item.id}
    human={state.settings.humanProfile} runLogs={item.activeRuns.length ? state.runLogs : noLogs} onEvent={onEvent} />);
}
