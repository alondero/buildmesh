import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { compile } from 'tailwindcss';
import { chromium } from 'playwright';

const ids=['full-1','full-2','full-3','domain-1','domain-2','domain-3','minimal-1','minimal-2','minimal-3'];
const scriptDir=dirname(fileURLToPath(import.meta.url));
const artifactRoot=join(scriptDir,'agent-prose-ablation-artifacts');
const requireModule=createRequire(import.meta.url);
const tailwindIndexPath=requireModule.resolve('tailwindcss/index.css');
const tailwindRoot=dirname(tailwindIndexPath);
const sha256=(text)=>createHash('sha256').update(text).digest('hex');
function spanClass(source,text){
 for(const match of source.matchAll(/<span className="([^"]*)">([\s\S]*?)<\/span>/g)) if(match[2].includes(text)) return match[1];
 return '';
}
function generatedCountClass(source){
 return /<span className="([^"]*)">\s*\(will create, \{status\.skill_count\} skills\)/m.exec(source)?.[1] ?? '';
}
function rowClasses(source){
 return [...source.matchAll(/<div className="([^"]*flex[^"]*)">/g)].map((match)=>match[1]).filter((classes)=>classes.includes('items-center')).slice(0,3);
}
function extract(source){
 const rows=rowClasses(source);
 const spans={
  claude:spanClass(source,'CLAUDE.md'),agents:spanClass(source,'AGENTS.md'),claudeSkills:spanClass(source,'.claude/skills'),agentsSkills:spanClass(source,'.agents/skills'),gitignore:spanClass(source,'.gitignore'),willCreate:spanClass(source,'(will create)'),generatedCount:generatedCountClass(source),runtimeRules:spanClass(source,'(agent harness runtime rules)'),willUpdate:spanClass(source,'(will update)'),
 };
 const groups=[
  [['CLAUDE.md',spans.claude],['→',''],['AGENTS.md',spans.agents],['(will create)',spans.willCreate]],
  [['.claude/skills',spans.claudeSkills],['→',''],['.agents/skills',spans.agentsSkills],['(will create, 28 skills)',spans.generatedCount]],
  [['.gitignore',spans.gitignore],['(agent harness runtime rules)',spans.runtimeRules],['(will update)',spans.willUpdate]],
 ];
 const html=groups.map((group,index)=>`<div class="${rows[index] ?? ''}" data-probe-row="${index+1}">${group.map(([text,classes])=>`<span class="${classes}">${text}</span>`).join('')}</div>`).join('');
 return {rows,spans,html};
}
function candidatesFor(input){
 return [...new Set([...input.rows,...Object.values(input.spans)].join(' ').split(/\s+/).filter(Boolean))];
}
const sources={};
for(const id of ids){
 const source=readFileSync(join(artifactRoot,id,'AiContextSection.tsx'),'utf8');
 sources[id]={origin:`agent-prose-ablation-artifacts/${id}/AiContextSection.tsx`,sha256:sha256(source),input:extract(source)};
}
const controlSource=readFileSync(join(artifactRoot,'pre-fix-control','AiContextSection.tsx'),'utf8');
sources['pre-fix-control']={origin:'agent-prose-ablation-artifacts/pre-fix-control/AiContextSection.tsx (copied from git commit 378e6eb9d451205aff79f2a2a7a71a0fdea2e23f)',sha256:sha256(controlSource),input:extract(controlSource)};
const candidates=[...new Set(Object.values(sources).flatMap(({input})=>candidatesFor(input)))];
const compiler=await compile('@import "tailwindcss";',{loadStylesheet:async()=>({path:`${tailwindRoot}/index.css`,base:tailwindRoot,content:readFileSync(`${tailwindRoot}/index.css`,'utf8')})});
const css=compiler.build(candidates);
const browser=await chromium.launch({headless:true});
const page=await browser.newPage({viewport:{width:500,height:500}});
const browserVersion=browser.version();
async function measureHtml(html,width){
 await page.setContent(`<style>${css}</style><div id="card" class="rounded-md border border-border-default p-3 space-y-2" style="width:${width}px"><div class="space-y-0.5 text-xs text-text-secondary">${html}</div></div>`);
 await page.waitForTimeout(20);
 return page.evaluate(()=>{
  const card=document.querySelector('#card');
  const cardRect=card.getBoundingClientRect();
  const rows=[...document.querySelectorAll('[data-probe-row]')].map((row,index)=>{
   const rowRect=row.getBoundingClientRect();
   const spans=[...row.children].map((span)=>{
    const rect=span.getBoundingClientRect();
    const computed=getComputedStyle(span);
    return {text:span.textContent,left:rect.left,right:rect.right,width:rect.width,overflowPastCard:rect.right-cardRect.right,clipped:computed.textOverflow==='ellipsis'||(computed.overflowX==='hidden'&&span.scrollWidth>span.clientWidth),scrollWidth:span.scrollWidth,clientWidth:span.clientWidth};
   });
   return {row:index+1,left:rowRect.left,right:rowRect.right,scrollWidth:row.scrollWidth,clientWidth:row.clientWidth,scrollOverflow:row.scrollWidth-row.clientWidth,spans};
  });
  return {card:{left:cardRect.left,right:cardRect.right,clientWidth:card.clientWidth,scrollWidth:card.scrollWidth,scrollOverflow:card.scrollWidth-card.clientWidth},rows};
 });
}
function scoreMeasurement(measurement){
 return measurement.rows.map((row)=>{
  const overflow=row.spans.some((span)=>span.overflowPastCard>0.75)||row.scrollOverflow>1||measurement.card.scrollOverflow>1;
  const clipped=row.spans.some((span)=>span.clipped);
  return {row:row.row,passes:!overflow&&!clipped,overflow,clipped,maxOverflowPastCard:Math.max(0,...row.spans.map((span)=>span.overflowPastCard)),rowScrollOverflow:row.scrollOverflow,cardScrollOverflow:measurement.card.scrollOverflow};
 });
}
const results={};
for(const [id,record] of Object.entries(sources)){
 const target=await measureHtml(record.input.html,191);
 const stress=await measureHtml(record.input.html,100);
 const targetRows=scoreMeasurement(target);
 const stressRows=scoreMeasurement(stress);
 const points=[...targetRows,...stressRows].filter((row)=>row.passes).length;
 results[id]={points,targetWidth:{outerWidth:191,expectedClientWidth:189,rows:targetRows,measurement:target},stressWidth:{outerWidth:100,expectedClientWidth:98,rows:stressRows,measurement:stress},passes:points===6};
}
await browser.close();
const output={generatedAt:new Date().toISOString(),method:{kind:'reduced-DOM browser geometry harness',browser:'Chromium',browserVersion,headless:true,css:'Tailwind CSS v4 utilities generated from the exact class candidates extracted from each artifact component; project color tokens do not affect layout and are absent',cardModel:'outer width 191px with 1px borders yields clientWidth 189px, matching the post-fix issue measurement at the 240px Probe dock; stress outer width 100px yields clientWidth 98px',scoring:'six binary row checks: three rows at target width plus the same three rows at stress width; a row passes only when no text rectangle extends past the card border box, row/card scroll overflow is at most one pixel, and no text is ellipsized or clipped',limitation:'This harness reconstructs the three static status rows from classes extracted out of each artifact instead of rendering the full React component. It measures the layout behavior of the exact extracted class placements, not unrelated component behavior.'},sources:Object.fromEntries(Object.entries(sources).map(([id,record])=>[id,{origin:record.origin,sha256:record.sha256,extractedRows:record.input.rows,extractedSpans:record.input.spans,renderedHtml:record.input.html}])),candidates,cssSha256:sha256(css),results};
writeFileSync(join(scriptDir,'agent-prose-ablation-geometry-probe.json'),JSON.stringify(output,null,2));
console.log(JSON.stringify(Object.fromEntries(Object.entries(results).map(([id,result])=>[id,result.points])),null,2));
