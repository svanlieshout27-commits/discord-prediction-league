#!/usr/bin/env node
/*
  refresh.mjs — the weekly auto-refresh for the Discord Prediction League.

  For each round in config.json it:
    1. fetches that matchday's fixtures + results from football-data.org
    2. fetches the round's published Google Form CSV of predictions
    3. parses predictions (scores per match, banker, joker, featured-game bonuses)
    4. assembles data.json and injects it into index.html (via the DATA markers)

  FEATURED GAME (optional, per round in config.json):
    "featured": "Man Utd v Man City"        -> the marquee fixture that week
    "featuredResult": { "firstTeam": "", "firstScorer": "" }
        -> you fill these in by hand AFTER the game (free API has no scorer data).
           Leave blank until played; the bonuses score once you enter them.

  Needs the token in env:  FOOTBALL_DATA_TOKEN
  Run:  FOOTBALL_DATA_TOKEN=xxx node refresh.mjs
*/
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, "config.json"), "utf8"));
const TOKEN = process.env.FOOTBALL_DATA_TOKEN;
if (!TOKEN) { console.error("Missing FOOTBALL_DATA_TOKEN env var"); process.exit(1); }

/* ---------- tiny CSV parser (handles quotes, commas, newlines) ---------- */
function parseCSV(text){
  const rows=[]; let row=[], field="", i=0, q=false;
  text=text.replace(/\r\n/g,"\n").replace(/\r/g,"\n");
  while(i<text.length){
    const c=text[i];
    if(q){
      if(c==='"'){ if(text[i+1]==='"'){field+='"';i++;} else q=false; }
      else field+=c;
    } else {
      if(c==='"') q=true;
      else if(c===',') { row.push(field); field=""; }
      else if(c==='\n'){ row.push(field); rows.push(row); row=[]; field=""; }
      else field+=c;
    }
    i++;
  }
  if(field.length||row.length){ row.push(field); rows.push(row); }
  return rows.filter(r=>r.length>1 || (r.length===1 && r[0].trim()!==""));
}

// Fetch the WHOLE season's matches in ONE request and cache them, then serve
// each matchday from that cache. The free tier allows ~10 calls/minute, so
// calling the API once per round breaks once you have 11+ rounds. One call for
// the season keeps us well under the limit no matter how many gameweeks exist.
let _allMatches = null;
async function getAllMatches(){
  if(_allMatches) return _allMatches;
  const url=`https://api.football-data.org/v4/competitions/PL/matches?season=${cfg.season}`;
  const r=await fetch(url,{headers:{"X-Auth-Token":TOKEN}});
  if(!r.ok) throw new Error("football-data "+r.status+" (season matches)");
  const d=await r.json();
  _allMatches = d.matches || [];
  return _allMatches;
}
async function fetchFixtures(matchday){
  const all = await getAllMatches();
  return all
    .filter(m=> m.matchday===matchday)
    .sort((a,b)=> a.utcDate.localeCompare(b.utcDate))
    .map(m=>{
      const home=m.homeTeam.shortName||m.homeTeam.name;
      const away=m.awayTeam.shortName||m.awayTeam.name;
      const ft=m.score.fullTime;
      const played=m.status==="FINISHED";
      return { home, away, hg: played?ft.home:null, ag: played?ft.away:null, played, kickoff:m.utcDate };
    });
}

async function fetchCSV(url){
  if(!url || url.includes("PASTE_YOUR")) return null;
  const r=await fetch(url);
  if(!r.ok) throw new Error("CSV fetch "+r.status);
  return parseCSV(await r.text());
}

const PSEUDO_COL = "Your pseudonym / player code";
const BANKER_COL = "BANKER — which match are you most confident about? (it scores DOUBLE)";
const JOKER_COL  = "Play your JOKER this week? (doubles your WHOLE coupon — limited uses per season)";

/* ---- name merges: if someone enters a different pseudonym one week, map it
   back to their canonical name here so their points stay on one row.
   Key = the typed name (any casing), value = the canonical name to keep.     */
const ALIASES = {
  "an": "Cowan",
  "atcolin": "Colin",
  "signori": "Gazman"
};
function canonName(raw){
  const t = (raw||"").trim();
  return ALIASES[t.toLowerCase()] || t;
}

function colIndex(header, name){ return header.findIndex(h=>h.trim()===name); }
// bonus columns are matched loosely by their opening words, so the fixture name
// in the question title (which changes each week) doesn't have to match exactly.
// Returns ALL matching columns (a form can end up with duplicate bonus questions);
// per row we then take the first copy the player actually filled in.
function colsStartingWith(header, prefix){
  const p=prefix.toLowerCase(), out=[];
  header.forEach((h,i)=>{ if(h.trim().toLowerCase().startsWith(p)) out.push(i); });
  return out;
}
function firstFilled(row, idxs){
  for(const i of idxs){ const v=(row[i]||"").trim(); if(v) return v; }
  return "";
}
// resolve the config "featured" string to a real "Home v Away" from the fixtures
function resolveFeatured(str, fixtures){
  const s=(str||"").trim(); if(!s) return null;
  let f=fixtures.find(f=>`${f.home} v ${f.away}`===s);
  if(!f) f=fixtures.find(f=>s.toLowerCase().startsWith(f.home.toLowerCase()));
  if(!f) f=fixtures.find(f=>s.toLowerCase().includes(f.home.toLowerCase()));
  return f ? `${f.home} v ${f.away}` : s;
}

/* main */
const players = new Map(); // pseudonym -> { name, bankers:{}, jokers:[], picks:{}, bonus:{} }
const rounds = [];

for(const rd of cfg.rounds){
  const fixtures = await fetchFixtures(rd.matchday);

  // manual result overrides — for when the data feed lags or drops a result you
  // already know. In config.json add:  "results": { "Home v Away": "2-1", ... }
  const manual = rd.results || {};
  for(const f of fixtures){
    if(f.played) continue;
    const raw = manual[`${f.home} v ${f.away}`] ?? manual[f.home];
    const mm = (typeof raw==="string") && raw.match(/^\s*(\d+)\s*-\s*(\d+)\s*$/);
    if(mm){ f.hg=+mm[1]; f.ag=+mm[2]; f.played=true; }
  }

  const featured = rd.featured ? resolveFeatured(rd.featured, fixtures) : null;
  rounds.push({
    id:rd.id, label:rd.label, fixtures,
    featured,
    featuredResult: rd.featuredResult || null
  });

  // ---- manual entries (e.g. a late entry pasted by hand) --------------------
  // config:  "manual": { "PlayerName": {
  //            "picks": { "Home v Away": "2-1", ... },   // omit a fixture to void it (scores 0)
  //            "banker": "Home v Away", "joker": false,
  //            "firstTeam": "", "firstScorer": "" } }
  if(rd.manual){
    for(const [rawName, entry] of Object.entries(rd.manual)){
      const mname=canonName(rawName), mnorm=mname.toLowerCase();
      if(!players.has(mnorm)) players.set(mnorm,{ name:mname, bankers:{}, jokers:[], picks:{}, bonus:{} });
      const mp=players.get(mnorm); mp.name=mname;
      const pk=entry.picks||{};
      mp.picks[rd.id]=fixtures.map(f=>{
        let v=pk[`${f.home} v ${f.away}`];
        if(v==null){ const k=Object.keys(pk).find(k=>k.toLowerCase().startsWith(f.home.toLowerCase())); v=k?pk[k]:null; }
        const m=typeof v==="string" && v.match(/^\s*(\d+)\s*-\s*(\d+)\s*$/);
        return m ? { hg:+m[1], ag:+m[2] } : null;     // omitted/blank = null = scores 0
      });
      if(entry.banker){
        let bi=fixtures.findIndex(f=>`${f.home} v ${f.away}`===entry.banker);
        if(bi<0) bi=fixtures.findIndex(f=>entry.banker.toLowerCase().startsWith(f.home.toLowerCase()));
        if(bi>=0) mp.bankers[rd.id]=bi;
      }
      if(entry.joker && !mp.jokers.includes(rd.id)) mp.jokers.push(rd.id);
      if(featured && (entry.firstTeam || entry.firstScorer))
        mp.bonus[rd.id]={ firstTeam:entry.firstTeam||"", firstScorer:entry.firstScorer||"" };
    }
  }

  const csv = await fetchCSV(rd.csvUrl);
  if(!csv || csv.length<2) continue;              // no responses yet
  const header = csv[0];
  const iPseudo = colIndex(header, PSEUDO_COL);
  const iBanker = colIndex(header, BANKER_COL);
  const iJoker  = colIndex(header, JOKER_COL);
  const iFirstTeam   = colsStartingWith(header, "first team to score");
  const iFirstScorer = colsStartingWith(header, "first goalscorer");
  // pre-find each fixture's two goal columns by exact title
  const cols = fixtures.map(f=>({
    h: colIndex(header, `${f.home} goals — (${f.home} v ${f.away})`),
    a: colIndex(header, `${f.away} goals — (${f.home} v ${f.away})`)
  }));

  for(let r=1;r<csv.length;r++){
    const row=csv[r];
    const name=canonName(row[iPseudo]);
    if(!name) continue;
    const norm=name.toLowerCase();
    if(!players.has(norm)) players.set(norm,{ name, bankers:{}, jokers:[], picks:{}, bonus:{} });
    const p=players.get(norm);
    p.name=name; // keep latest casing

    const g = v => { const n=parseInt(String(v).replace("+",""),10); return isNaN(n)?0:n; };
    p.picks[rd.id] = cols.map(c=>({ hg:g(row[c.h]), ag:g(row[c.a]) }));

    // void specific fixtures for a late/partial entry — those picks score 0
    // config:  "void": { "PlayerName": ["Home v Away", ...] }
    if(rd.void && rd.void[name]){
      for(const vstr of rd.void[name]){
        let vi=fixtures.findIndex(f=>`${f.home} v ${f.away}`===vstr);
        if(vi<0) vi=fixtures.findIndex(f=>vstr.toLowerCase().startsWith(f.home.toLowerCase()));
        if(vi>=0) p.picks[rd.id][vi]=null;
      }
    }

    if(iBanker>=0){
      const bval=(row[iBanker]||"").trim();
      let bi=fixtures.findIndex(f=>`${f.home} v ${f.away}`===bval);
      if(bi<0 && bval) bi=fixtures.findIndex(f=>bval.startsWith(f.home));
      if(bi<0 && bval) bi=fixtures.findIndex(f=>bval.toLowerCase().includes(f.home.toLowerCase()));
      if(bi>=0) p.bankers[rd.id]=bi;
    }
    if(iJoker>=0 && (row[iJoker]||"").trim().toLowerCase()==="yes"){
      if(!p.jokers.includes(rd.id)) p.jokers.push(rd.id);
    }
    // featured-game bonus predictions (only if the round has a featured game).
    // If this player voided the featured game (e.g. late entry), their bonus doesn't count.
    const featuredVoided = rd.void && rd.void[name] && rd.void[name].some(v=> v===featured || (featured && featured.toLowerCase().startsWith(v.toLowerCase().split(" v ")[0])));
    if(featured && !featuredVoided && (iFirstTeam.length || iFirstScorer.length)){
      p.bonus[rd.id] = {
        firstTeam:   firstFilled(row, iFirstTeam),
        firstScorer: firstFilled(row, iFirstScorer)
      };
    }
  }

  // correct individual picks for a CSV entry (fix a typo'd score). Applied after
  // the CSV is read. config:  "pickFix": { "PlayerName": { "Home v Away": "1-1", ... } }
  if(rd.pickFix){
    for(const [rawName, fixes] of Object.entries(rd.pickFix)){
      const p = players.get(canonName(rawName).toLowerCase());
      if(!p || !p.picks[rd.id]) continue;
      for(const [fxName, score] of Object.entries(fixes)){
        let idx=fixtures.findIndex(f=>`${f.home} v ${f.away}`===fxName);
        if(idx<0) idx=fixtures.findIndex(f=>fxName.toLowerCase().startsWith(f.home.toLowerCase()));
        const m=typeof score==="string" && score.match(/^\s*(\d+)\s*-\s*(\d+)\s*$/);
        if(idx>=0 && m) p.picks[rd.id][idx]={ hg:+m[1], ag:+m[2] };
      }
    }
  }
}

/* sticky results — never lose a result we've already recorded, even if the feed
   later drops it back to "not played" (provider hiccup). */
try{
  const prev = JSON.parse(readFileSync(join(here,"data.json"),"utf8")).rounds || [];
  for(const rd of rounds){
    const old = prev.find(o=>o.id===rd.id); if(!old) continue;
    for(const f of rd.fixtures){
      if(f.played) continue;
      const o = old.fixtures.find(x=>x.home===f.home && x.away===f.away);
      if(o && o.played && o.hg!=null && o.ag!=null){ f.hg=o.hg; f.ag=o.ag; f.played=true; }
    }
  }
}catch{ /* no previous data.json yet — fine */ }

const predictions=[...players.values()];
const data={
  lastUpdated: new Date().toISOString().slice(0,16).replace("T"," ")+" UTC",
  rounds, predictions
};

/* write data.json + inject into index.html */
writeFileSync(join(here,"data.json"), JSON.stringify(data,null,2));
const htmlPath=join(here,"index.html");
let html=readFileSync(htmlPath,"utf8");
const marker=/\/\*__DATA_START__\*\/[\s\S]*?\/\*__DATA_END__\*\//;
if(marker.test(html)){
  html=html.replace(marker,"/*__DATA_START__*/"+JSON.stringify(data,null,2)+"/*__DATA_END__*/");
  writeFileSync(htmlPath,html);
}
console.log(`Refreshed: ${rounds.length} round(s), ${predictions.length} player(s). Updated ${data.lastUpdated}`);
