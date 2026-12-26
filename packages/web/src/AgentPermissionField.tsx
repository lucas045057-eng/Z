import { useId } from 'react';
import { ShieldAlert } from 'lucide-react';
import { PermissionModeSchema, type PermissionMode } from '@z/shared';

const modes = {
  safe_approval: {
    label: '安全审批模式（严格隔离）',
    execution: '先只读分析，修改前由你审批方案。',
    autonomous: '自主活动不读取项目文件或私聊记录。',
  },
  trust_workspace: {
    label: '工作区信任模式',
    execution: 'Agent 可直接修改工作区文件并执行命令。请只对可信的项目开启。',
    autonomous: '自主活动可参考近期对话、读写工作区文件并执行命令。',
  },
  full_access: {
    label: '完全访问模式',
    execution: 'Agent 可直接执行本机命令并读写工作区以外的文件，无需审批。',
    autonomous: '自主活动可参考近期对话，无需审批即可执行本机命令并读写工作区以外的文件。',
  },
};

export function AgentPermissionField({ scope, value, onChange }: {
  scope: 'execution' | 'autonomous';
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
}) {
  const descriptionId = useId();
  const fullAccess = value === 'full_access';
  return <div>
    <label className="field">{scope === 'execution' ? '执行权限' : '自主活动权限'}
      <select value={value} aria-describedby={descriptionId}
        onChange={e => onChange(PermissionModeSchema.parse(e.target.value))}>
        {PermissionModeSchema.options.map(mode => <option key={mode} value={mode}>{modes[mode].label}</option>)}
      </select>
    </label>
    <p id={descriptionId} className={fullAccess ? 'agent-warning mt-2' : 'muted mt-1'}>
      {fullAccess && <ShieldAlert size={18} aria-hidden="true" />}{modes[value][scope]}
    </p>
  </div>;
}
