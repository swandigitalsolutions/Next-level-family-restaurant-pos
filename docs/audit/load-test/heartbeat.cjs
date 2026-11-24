const fs = require('fs');
const out = process.argv[2], secs = Number(process.argv[3]);
const end = Date.now() + secs * 1000;
let last = Date.now(), ticks = 0; const gaps = [];
const t = setInterval(() => {
  const now = Date.now(); ticks++;
  if (now - last > 500) gaps.push({ at: new Date(now).toISOString(), ms: now - last });
  last = now;
  if (now > end) { clearInterval(t); fs.writeFileSync(out, JSON.stringify({ ticks, gaps }, null, 1)); }
}, 100);
