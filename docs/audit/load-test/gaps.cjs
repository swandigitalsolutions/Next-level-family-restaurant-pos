const f = process.argv[2];
const rows = require('fs').readFileSync(f, 'utf8').trim().split('\n').slice(1).map(l => l.split(','));
let prev = null, n = 0;
for (const r of rows) {
  const t = Date.parse(r[0]);
  if (prev && t - prev.t > 3500) { n++; console.log('gap', ((t - prev.t) / 1000).toFixed(1) + 's', prev.s.slice(11, 19), '->', r[0].slice(11, 19), 'node cpu used', (r[1] - prev.c).toFixed(2) + 's', 'pg cpu used', (r[3] - prev.p).toFixed(2) + 's'); }
  prev = { t, s: r[0], c: +r[1], p: +r[3] };
}
console.log(f, 'samples', rows.length, 'gaps', n);
