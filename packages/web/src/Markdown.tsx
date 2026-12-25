import { Children, cloneElement, createContext, isValidElement, memo, useContext, type ReactNode } from 'react';
import { indexAgentHandles, matchHashtags, type Agent } from '@z/shared';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from './navigation';

function safeUrl(value: string): string | undefined {
  if (!/^(?:https?:\/\/|mailto:)/i.test(value) || !URL.canParse(value)) return undefined;
  return value;
}

const InsideLink = createContext(false);

export function ExternalLink({ href, children }: { href?: string; children: ReactNode }) {
  // A linked Markdown image already has a destination. Keep only its alt text inside that link.
  const nested = useContext(InsideLink);
  return !nested && href && safeUrl(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer"><InsideLink value>{children}</InsideLink></a>
    : <>{children}</>;
}

export const Markdown = memo(function Markdown({ body, agents }: { body: string; agents: Agent[] }) {
  const handles = indexAgentHandles(agents);

  function mentions(text: string) {
    if (!text.includes('@')) return text;
    return text.split(/(?<![\w@+%-])(@[\w\p{Script=Han}]+)/gu).map((part, index) => {
      const id = index % 2 ? handles.get(part.slice(1))?.id : undefined;
      return id ? <Link key={index} href={'/agents/' + encodeURIComponent(id)}>{part}</Link> : part;
    });
  }

  function linkText(children: ReactNode): ReactNode {
    return Children.map(children, child => {
      if (isValidElement<{ children?: ReactNode }>(child) &&
          (child.type === 'strong' || child.type === 'em' || child.type === 'del')) {
        return cloneElement(child, {}, linkText(child.props.children));
      }
      if (typeof child !== 'string') return child;
      if (!child.includes('#')) return mentions(child);
      const parts: ReactNode[] = [];
      let start = 0;
      for (const { tag, index, text } of matchHashtags(child)) {
        parts.push(mentions(child.slice(start, index)),
          <Link key={index} href={'/tags/' + encodeURIComponent(tag)}>{text}</Link>);
        start = index + text.length;
      }
      parts.push(mentions(child.slice(start)));
      return parts;
    });
  }

  return (
    <div className="moment-prose">
      <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} urlTransform={safeUrl} components={{
        a: ({ href, children }) => <ExternalLink href={href}>{children}</ExternalLink>,
        // Opening a feed must not contact third-party image servers. Uploaded images use Attachments.
        img: ({ src, alt }) => <ExternalLink href={typeof src === 'string' ? src : undefined}>
          {alt || '查看图片'}
        </ExternalLink>,
        p: ({ children }) => <p>{linkText(children)}</p>,
        li: ({ children, className }) => <li className={className}>{linkText(children)}</li>,
        td: ({ children, style }) => <td style={style}>{linkText(children)}</td>,
        th: ({ children, style }) => <th style={style}>{linkText(children)}</th>,
        table: ({ children }) => <div className="moment-table"><table>{children}</table></div>,
      }}>{body}</ReactMarkdown>
    </div>
  );
});
