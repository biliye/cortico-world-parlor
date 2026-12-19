// 本地指示图案不代表账号头像。只将固定素材放入 SVG，名字仅用于选色。
function portrait(background: string, fur: string, ears: string, cheeks = '') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
    <circle cx="24" cy="24" r="24" fill="${background}"/>
    <g fill="${fur}">${ears}<ellipse cx="24" cy="28" rx="17" ry="13"/></g>
    ${cheeks}
    <g fill="#3c342e"><ellipse cx="17" cy="27" rx="1.65" ry="2"/><ellipse cx="31" cy="27" rx="1.65" ry="2"/><path d="M22 30h4q0 4-4 0"/></g>
    <path d="M21 33q1.5 2 3-.5q1.5 2.5 3 .5" fill="none" stroke="#664837" stroke-width="1.1"/>
    <path d="M12 31h3m18 0h3" stroke="#ed977c" stroke-width="2.5" opacity=".7" stroke-linecap="round"/>
  </svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const bunny = portrait('#d2e8dc', '#fcf8e8',
  '<path d="M14 25Q5 2 15 5Q21 8 21 19M27 19Q28 3 35 5Q42 8 34 26"/><path d="M14 10l3 10m16-10-3 10" stroke="#efb7a5" stroke-width="3" stroke-linecap="round"/>');
const peers = [
  portrait('#e7e2f6', '#777396', '<path d="M9 25L11 8L21 16H27L37 8L39 25"/>',
    '<path fill="#fff5e8" d="M24 21Q20 30 12 36Q24 46 36 36Q27 30 24 21"/>'),
  portrait('#fae4ce', '#e9914c', '<path d="M9 30Q4 3 9 7L22 17H26L39 7Q45 6 39 30"/><path d="M12 20L10 12L18 18M36 20L38 12L30 18" fill="#ffc68c"/>',
    '<path fill="#fff7dd" d="M7 26Q19 25 24 33Q29 25 41 26Q40 41 24 41T7 26"/>'),
  portrait('#dce7f5', '#fffdf8', '<circle cx="14" cy="19" r="8"/><circle cx="24" cy="15" r="9"/><circle cx="34" cy="19" r="8"/>'),
];

export function messagePortrait(sender: string, sent: boolean): string {
  if (sent) return bunny;
  let hash = 0;
  for (const char of sender) hash = (hash * 5 + char.charCodeAt(0)) >>> 0;
  return peers[hash % peers.length];
}
