import './moment.css';

export function Diff({ value }: { value: string }) {
  return (
    <pre className="moment-diff"><code>{value.split('\n').map((line, index) => {
      const change = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined;
      return <span key={index} className={change}>{line || '\u00a0'}</span>;
    })}</code></pre>
  );
}
