#!/bin/bash
# bash run-scenario.sh <sessions> <seconds> <label> <thinkScale>
set -e
L="$(cd "$(dirname "$0")" && pwd)"; cd "$L"
export BACKEND="$(cd "$L/../../../pos/aws/backend" && pwd)"
PG="postgres://postgres@127.0.0.1:55432/posdb_load"
SPID=$(powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort 8081 -State Listen).OwningProcess")
node -e '
const {Client}=require(process.env.BACKEND+"/node_modules/pg");(async()=>{const c=new Client(process.argv[1]);await c.connect();
await c.query("select pg_stat_statements_reset()").catch(()=>{});
const s=(await c.query("select xact_commit,xact_rollback,blks_read,blks_hit,deadlocks,tup_inserted from pg_stat_database where datname=$1",["posdb_load"])).rows[0];
require("fs").writeFileSync("pgstat-before.json",JSON.stringify(s));await c.end()})()' "$PG"
rm -f stop.flag
powershell -NoProfile -File "$(cygpath -w "$L/sampler.ps1")" -ServerPid "$SPID" -Out "$(cygpath -w "$L/samples-$3.csv")" -StopFile "$(cygpath -w "$L/stop.flag")" &
node loadtest.mjs "$1" "$2" "$3" "$4" | tee "loadtest-$3.log"
touch stop.flag; sleep 3
node -e '
const {Client}=require(process.env.BACKEND+"/node_modules/pg");const fs=require("fs");(async()=>{const c=new Client(process.argv[1]);await c.connect();
const b=JSON.parse(fs.readFileSync("pgstat-before.json"));
const a=(await c.query("select xact_commit,xact_rollback,blks_read,blks_hit,deadlocks,tup_inserted from pg_stat_database where datname=$1",["posdb_load"])).rows[0];
const d={};for(const k of Object.keys(a))d[k]=Number(a[k])-Number(b[k]);
const res=JSON.parse(fs.readFileSync("result-"+process.argv[2]+".json"));
const rows=fs.readFileSync("samples-"+process.argv[2]+".csv","utf8").trim().split(/\r?\n/).slice(1).map(l=>l.split(","));
const cores=20, ts=rows.map(r=>new Date(r[0]).getTime());
const rate=(i,col)=>((Number(rows[i][col])-Number(rows[i-1][col]))/((ts[i]-ts[i-1])/1000))*100;
const node=[],pg=[];for(let i=1;i<rows.length;i++){node.push(rate(i,1));pg.push(rate(i,3));}
const avg=a=>a.length?+(a.reduce((x,y)=>x+y,0)/a.length).toFixed(1):null, mx=a=>a.length?+Math.max(...a).toFixed(1):null;
res.resources={note:"CPU % of ONE core (100 = one full core); machine has "+cores+" logical cores",server_cpu_avg:avg(node),server_cpu_peak:mx(node),server_ram_peak_mb:Math.max(...rows.map(r=>+r[2])),pg_cpu_avg:avg(pg),pg_cpu_peak:mx(pg),pg_ram_peak_mb:Math.max(...rows.map(r=>+r[4])),pg_procs_peak:Math.max(...rows.map(r=>+r[5]))};
res.db={...d,tps:+(d.xact_commit/res.seconds).toFixed(1),cache_hit_pct:+(100*d.blks_hit/Math.max(1,d.blks_hit+d.blks_read)).toFixed(2)};
const top=await c.query("select calls, round(total_exec_time::numeric,0) total_ms, round(mean_exec_time::numeric,2) mean_ms, round(max_exec_time::numeric,1) max_ms, left(regexp_replace(query,$1,$2,$3),110) q from pg_stat_statements where dbid=(select oid from pg_database where datname=$4) order by total_exec_time desc limit 12",["\\s+"," ","g","posdb_load"]).catch(e=>({rows:[{q:"pg_stat_statements unavailable: "+e.message}]}));
res.topQueries=top.rows;
fs.writeFileSync("result-"+process.argv[2]+".json",JSON.stringify(res,null,2));
console.log("RESOURCES",JSON.stringify(res.resources));console.log("DB",JSON.stringify(res.db));console.table(top.rows);await c.end()})()' "$PG" "$3"
