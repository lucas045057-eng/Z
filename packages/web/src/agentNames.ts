import type { Agent } from '@z/shared';

export function agentNameMatcher(query: string) {
  const term = query.trim().toLowerCase().replace(/^@/, '');
  return (agent: Agent) => !term ||
    (agent.displayName + ' @' + agent.handle).toLowerCase().includes(term) ||
    Boolean(agent.handleAliases?.some(alias => alias.toLowerCase().includes(term)));
}
