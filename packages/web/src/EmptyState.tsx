import { useId, type ReactNode } from 'react';
import { Bell, Bot, Hash, Images, Pencil, Reply, UsersRound } from 'lucide-react';

const badges = {
  feed: null, chat: null, bookmarks: null, notifications: Bell, lists: UsersRound,
  topic: Hash, memo: Pencil, media: Images, agents: Bot, replies: Reply,
};
type Kind = keyof typeof badges;

function EmptyArt({ kind }: { kind: Kind }) {
  const id = useId();
  const blue = `url(#${id}-blue)`;
  const ink = `url(#${id}-ink)`;
  const paper = `url(#${id}-paper)`;
  const shadow = `url(#${id}-shadow)`;
  const chat = kind === 'chat' || kind === 'replies';
  const folder = kind === 'lists' || kind === 'agents';
  const saved = kind === 'bookmarks';
  const Badge = badges[kind];

  return <svg className="empty-art" viewBox="0 0 264 156" aria-hidden="true" fill="none"
    strokeLinecap="round" strokeLinejoin="round">
    <defs>
      <linearGradient id={id + '-blue'} x2=".6" y2="1">
        <stop stopColor="#37ceff" /><stop offset=".57" stopColor="#007cff" /><stop offset="1" stopColor="#2649f5" />
      </linearGradient>
      <linearGradient id={id + '-ink'} x1=".2" x2=".7" y2="1">
        <stop stopColor="#344366" /><stop offset="1" stopColor="#0b1024" />
      </linearGradient>
      <linearGradient id={id + '-paper'} x2=".25" y2="1">
        <stop stopColor="#fff" /><stop offset="1" stopColor="#f4f9ff" />
      </linearGradient>
      <radialGradient id={id + '-glow'}>
        <stop stopColor="#cce8ff" /><stop offset="1" stopColor="#e4f2ff" stopOpacity="0" />
      </radialGradient>
      <filter id={id + '-shadow'} x="-.5" y="-.5" width="2" height="2">
        <feDropShadow dx="0" dy="4" stdDeviation="4" floodColor="#2057ad" floodOpacity=".18" />
      </filter>
    </defs>
    <ellipse cx="132" cy="76" rx="130" ry="75" fill={`url(#${id}-glow)`} />
    <ellipse cx="132" cy="142" rx="82" ry="9" fill={`url(#${id}-glow)`} />
    <g transform="rotate(-17 132 78)">
      <ellipse cx="132" cy="78" rx="113" ry="36" stroke="#bedcff" strokeDasharray="2 5" />
      <circle cx="20" cy="75" r="4" fill="#74c4ff" stroke="white" strokeWidth="2" />
    </g>
    <path fill="#007cff" d="M49 23q1 7 8 8-7 1-8 8-1-7-8-8 7-1 8-8M232 86q1 5 6 6-5 1-6 6-1-5-6-6 5-1 6-6" />
    <path fill="#84c4ff" d="M49 115q1 5 6 6-5 1-6 6-1-5-6-6 5-1 6-6" />
    <circle cx="198" cy="18" r="2.2" fill="#007cff" />
    <circle cx="23" cy="69" r="2" fill="#94caff" />
    <circle cx="220" cy="45" r="2.4" fill="#239aff" />

    {chat ? <g filter={shadow}>
      <g transform="rotate(-6 132 80)">
        <rect x="68" y="24" width="130" height="92" rx="13" fill={ink} />
        <path d="M82 37h13" stroke="#7389b1" strokeWidth="4" strokeDasharray=".1 6" />
        <path d="M87 49l9 9-9 9m18 0h14" stroke="white" strokeWidth="5" />
        <path d="M134 50h42m-42 11h28" stroke="#5c83b8" strokeWidth="4.5" />
      </g>
      <g transform="rotate(5 130 95)">
        <rect x="52" y="84" width="124" height="46" rx="12" fill={paper} stroke="#c1d8f6" />
        <circle cx="74" cy="107" r="11" fill={blue} />
        <path d="M96 102h52m-52 10h33" stroke="#9dbbe2" strokeWidth="5" />
      </g>
    </g> : folder ? <g filter={shadow} transform="rotate(-6 132 78)">
      <path d="M70 48Q70 36 82 36H112Q116 36 120 40L128 48H183Q195 48 195 60V107Q195 119 183 119H82Q70 119 70 107Z" fill={blue} />
      <g transform="rotate(12 135 77)">
        <rect x="87" y="30" width="93" height="77" rx="9" fill={paper} stroke="#bcdcff" />
        <path d="M104 47h46m-46 10h32" stroke="#b3caef" strokeWidth="4" />
      </g>
      <path d="M68 72Q68 60 80 60H119Q124 60 128 64L135 70H186Q197 70 196 81L193 110Q192 122 180 122H84Q73 122 72 110Z"
        fill={paper} stroke="#bad7ff" />
      <path d="M104 83h34m-34 12h25m-25 12h34" stroke="#90b7ef" strokeWidth="5" />
      <path d="M92 83h.1M92 95h.1M92 107h.1" stroke="#067bff" strokeWidth="5" />
    </g> : <g filter={shadow}>
      <rect x="76" y="28" width="116" height="88" rx="14" transform="rotate(10 134 72)" fill={blue} />
      <g transform="rotate(-7 132 76)">
        <rect x="71" y="34" width="122" height="88" rx="14" fill={paper} stroke="#c1d8f6" />
        {kind === 'media' ? <>
          <rect x="80" y="43" width="104" height="70" rx="7" fill="#e2f1ff" />
          <circle cx="148" cy="62" r="10" fill="#67b5ff" />
          <path d="M80 103L115 71Q119 67 123 71L147 93L162 81L184 101V106Q184 113 177 113H87Q80 113 80 106Z" fill="#99bff5" />
          <path d="M102 113L161 81Q164 79 167 81L184 97V106Q184 113 177 113Z" fill="#5398fb" />
        </> : <>
          <path d="M72 55H192" stroke="#e2edfd" />
          <path d="M84 45h17" stroke="#abc3e7" strokeWidth="5" strokeDasharray=".1 8" />
          <circle cx="92" cy="74" r="9.5" fill={blue} />
          <circle cx="92" cy="101" r="9.5" fill="#ccdeff" />
          <path d={saved ? 'M109 70H137M109 97H161' : 'M109 70H162M109 97H145'} stroke="#91add8" strokeWidth="5" />
          <path d="M109 79H130M109 106H134" stroke="#d1e2f8" strokeWidth="5" />
          {saved && <path d="M150 34h26v48q0 4-3 2l-10-8-10 8q-3 2-3-2z" fill={blue} />}
        </>}
      </g>
    </g>}

    {!chat && <g filter={shadow} transform="translate(32 67) rotate(-13)">
      <path d="M0 10Q0 0 10 0H33Q43 0 43 10V24Q43 34 33 34H15L3 41Q0 43 0 39Z" fill={ink} />
      <path d="M10 10l7 7-7 7m13 0h9" stroke="white" strokeWidth="4" />
    </g>}
    {!saved && <g filter={shadow} transform={chat ? 'translate(163 70) rotate(10)' : 'translate(160 78) rotate(10)'}>
      <path d="M0 14Q0 0 14 0H44Q58 0 58 14V51Q58 56 54 53L40 44H14Q0 44 0 30Z" fill={blue} />
      {Badge ? <Badge x={15} y={8} size={28} color="white" strokeWidth={2.2} />
        : <path d="M17 22h25" stroke="white" strokeWidth="7" strokeDasharray=".1 12" />}
    </g>}
  </svg>;
}

export function EmptyState({ kind, title, children, action }: {
  kind: Kind; title?: string; children: ReactNode; action?: ReactNode;
}) {
  return <div className="empty-state">
    <EmptyArt kind={kind} />
    {title && <h2>{title}</h2>}
    <p>{children}</p>
    {action}
  </div>;
}
