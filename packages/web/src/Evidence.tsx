import { useState } from 'react';
import type { EvidenceBundle, EvidenceEntry } from '@z/shared';
import { ChevronDown, Paperclip } from 'lucide-react';
import { ExternalLink } from './Markdown';
import { CopyButton } from './ui';
import { Diff } from './Diff';

const format = (item: EvidenceEntry) => typeof item === 'string' ? item : JSON.stringify(item, null, 2);
const label = (item: EvidenceEntry) => typeof item === 'string' ? item
  : item.title || item.name || item.path || item.url || format(item);

export function Evidence({ evidence }: { evidence: EvidenceBundle }) {
  const [open, setOpen] = useState(false);
  const { links = [], filesChanged = [], gitDiff, artifacts = [], logs, toolCalls = [], error } = evidence;
  const entries = typeof logs === 'string' ? (logs ? [logs] : []) : logs ?? [];
  const count = links.length + filesChanged.length + artifacts.length + entries.length
    + toolCalls.length + Number(Boolean(gitDiff)) + Number(Boolean(error));
  if (!count) return null;

  return (
    <div className="moment-evidence">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Paperclip size={15} />查看原始证据 · {count} 项<ChevronDown size={15} />
      </button>
      {open && <div className="moment-proof">
        {links.length > 0 && <section>
          <h4>参考链接</h4>
          {links.map((item, index) => <div key={index}>
            <ExternalLink href={typeof item === 'string' ? item : item.url}>{label(item)}</ExternalLink>
          </div>)}
        </section>}
        {filesChanged.length > 0 && <section>
          <h4>改动文件</h4>
          <div className="moment-paths">{filesChanged.map((item, index) =>
            <code key={index} title={format(item)}>{typeof item === 'string' ? item : item.path || label(item)}</code>,
          )}</div>
        </section>}
        {gitDiff && <section><h4>代码变更</h4><Diff value={gitDiff} /></section>}
        {artifacts.length > 0 && <section>
          <h4>产出文件</h4>
          {artifacts.map((item, index) => {
            const path = typeof item === 'string' ? item : item.path;
            const name = label(item);
            return <div key={index} className="moment-artifact">
              <div>
                <ExternalLink href={typeof item === 'string' ? item : item.url}>{name}</ExternalLink>
                {path && name !== path && <code>{path}</code>}
              </div>
              {path && <CopyButton text={path} label="复制路径" />}
            </div>;
          })}
        </section>}
        {entries.length > 0 && <section><h4>日志</h4><pre>{entries.map(format).join('\n')}</pre></section>}
        {toolCalls.length > 0 && <section><h4>工具调用</h4><pre>{toolCalls.map(format).join('\n')}</pre></section>}
        {error && <section className="moment-failure"><h4>错误信息</h4><pre>{error}</pre></section>}
      </div>}
    </div>
  );
}
