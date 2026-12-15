'use strict';
const fs=require('node:fs'),path=require('node:path');
const root=path.join(__dirname,'..');
const config=require('../config/techmeme.example.json');
// Bundle the exact tested CommonJS helpers; no external modules in n8n Cloud.
function bundle(){
 const names=['url-utils','deduplicate','format-message','techmeme-adapter','maintenance'];
 return 'const modules = {}; const load = name => modules[name];\n'+names.map(name=>{
 const code=fs.readFileSync(path.join(__dirname,name+'.js'),'utf8').replace(/\r\n/g,'\n').replace(/require\('\.\/([^']+)'\)/g,"load('$1')");
 return `modules['${name}'] = (() => { const module={exports:{}}; ${code}\nreturn module.exports; })();`;
 }).join('\n')+'\n';
}
function workflow(name){return {name,active:false,nodes:[],connections:{},settings:{executionOrder:'v1',timezone:'UTC',saveDataErrorExecution:'none',saveDataSuccessExecution:'none',saveManualExecutions:false,executionTimeout:180},pinData:{},tags:[]};}
function node(w,name,type,parameters,version=1,extra={}){w.nodes.push({id:name.toLowerCase().replace(/[^a-z0-9]+/g,'-'),name,type:'n8n-nodes-base.'+type,typeVersion:version,position:[(w.nodes.length%5)*260,Math.floor(w.nodes.length/5)*240],parameters,...extra});}
function connect(w,a,b,index=0){w.connections[a]??={main:[]}; w.connections[a].main[index]??=[];w.connections[a].main[index].push({node:b,type:'main',index:0});}
function coordinatorHttpParams(urlExpr,timeoutMs=15000){
 return {
  method:'POST',
  url:urlExpr,
  authentication:'genericCredentialType',
  genericAuthType:'httpHeaderAuth',
  sendHeaders:true,
  headerParameters:{parameters:[
   {name:'Content-Type',value:'application/json'},
   {name:'x-trendrelay-timestamp',value:'={{ $json.timestamp_sec }}'},
   {name:'x-trendrelay-request-id',value:'={{ $json.request_id }}'},
   {name:'x-trendrelay-owner-id',value:'={{ $json.owner_id }}'}
  ]},
  sendBody:true,
  specifyBody:'json',
  jsonBody:'={{ JSON.stringify($json.body) }}',
  options:{timeout:timeoutMs,redirect:{redirect:{followRedirects:false}}}
 };
}

const lib=bundle();
const techmemeFixture=require('../tests/fixtures/sample-items.json');

// WF-01 — TrendRelay News Publisher (Coordinator-authoritative single-writer boundary)
const w=workflow('WF-01 — TrendRelay News Publisher');
node(w,'Manual Trigger','manualTrigger',{});
node(w,'Schedule Trigger','scheduleTrigger',{rule:{interval:[{field:'hours',hoursInterval:1}]}},1.2,{disabled:true});
node(w,'Source Configuration','code',{jsCode:'return [{json:'+JSON.stringify(config)+'}];'},2);
node(w,'Synthetic Mode','if',{conditions:{options:{caseSensitive:true,leftValue:'',typeValidation:'strict',version:2},conditions:[{id:'mode',leftValue:'={{ $json.mode }}',rightValue:'synthetic',operator:{type:'string',operation:'equals'}}],combinator:'and'},options:{}},2.2);
node(w,'Synthetic Preview','code',{jsCode:lib+`const c=$input.first().json; const f=${JSON.stringify(techmemeFixture)}; const now=Date.now(); f.forEach((x,i)=>{const iso=new Date(now-(i+1)*1800000).toISOString(); x.isoDate=iso; x.pubDate=iso;}); return modules['techmeme-adapter'].filterItems(modules['techmeme-adapter'].normalizeItems(f),c,now).map(p=>({json:modules['format-message'].formatMessage(p,true)}));`},2);
node(w,'Production Acceptance Gate','code',{jsCode:lib+`const c=$input.first().json; if(c.mode!=='production')throw Error('INVALID_MODE'); modules['techmeme-adapter'].techmemeProductionGate(c); if(!/^-100[0-9]+$/.test(c.channel_id))throw Error('PRIVATE_CHANNEL_REQUIRED'); if(typeof c.coordinator_url!=='string'||!c.coordinator_url.startsWith('https://'))throw Error('COORDINATOR_HTTPS_REQUIRED'); return [{json:c}];`},2);
node(w,'Techmeme Access Gate','code',{jsCode:lib+`const c=$('Source Configuration').first().json; return [{json:modules['techmeme-adapter'].techmemeAccessGate(c)}];`},2);
node(w,'Fetch Techmeme RSS','rssFeedRead',{url:'={{ $json.feed_url }}',options:{ignoreSSL:false}},1.2,{retryOnFail:false});
node(w,'Normalize Filter Prepare Batch','code',{jsCode:lib+`const c=$('Source Configuration').first().json; const raw=$input.all().map(i=>i.json); const maxCandidates=Math.max(1,Math.min(25,c.publishing?.max_candidates_per_request||25)); const eligible=modules['techmeme-adapter'].filterItems(modules['techmeme-adapter'].normalizeItems(raw),c); const posts=eligible.slice(0,maxCandidates); if(posts.length===0)return []; const nowSec=Math.floor(Date.now()/1000); const execId=String(typeof $execution!=='undefined'&&$execution?.id?$execution.id:'manual').replace(/[^A-Za-z0-9_.:-]/g,'').slice(0,48); return [{json:{rss_items_fetched:raw.length,eligible_candidates:eligible.length,sent_candidates:posts.length,timestamp_sec:String(nowSec),request_id:'wf01-'+execId+'-'+nowSec,owner_id:'wf01-'+execId,body:{synthetic:false,rss_items_fetched:raw.length,items:posts.map(p=>({title:p.title,link:p.discussion_url,guid:p.discussion_url,isoDate:new Date(p.published_at).toISOString(),article_url:p.article_url}))}}}];`},2);
node(w,'Publish via Coordinator','httpRequest',coordinatorHttpParams('={{ $("Source Configuration").first().json.coordinator_url + "/v1/publish" }}',config.coordinator_timeout_ms),4.2,{retryOnFail:false});
node(w,'Validate Coordinator Response','code',{jsCode:`const batch=typeof $==='function'?($('Normalize Filter Prepare Batch')?.first?.()?.json||{}):{}; const res=$input.first().json; if(!res||res.ok!==true||!Array.isArray(res.results)){const code=typeof res?.error==='string'?res.error.replace(/[^A-Z0-9_]/g,'').slice(0,64):'COORDINATOR_PUBLISH_UNCERTAIN'; throw Error(code);} const publishedRows=res.results.filter(r=>r.status==='published'); const duplicateRows=res.results.filter(r=>r.status==='skipped'&&(r.reason==='DUPLICATE_POST_ID'||r.reason==='DUPLICATE_ARTICLE_KEY')); const newPubs=Number.isInteger(res.new_publications)?res.new_publications:publishedRows.length; return [{json:{ok:true,operation_id:res.operation_id,execution_timestamp:res.execution_timestamp||new Date().toISOString(),rss_items_fetched:batch.rss_items_fetched??null,eligible_candidates:Number.isInteger(res.eligible_candidates)?res.eligible_candidates:(batch.eligible_candidates??res.results.length),duplicate_candidates:Number.isInteger(res.duplicate_candidates)?res.duplicate_candidates:duplicateRows.length,new_publications:newPubs,published:newPubs,skipped:res.results.filter(r=>r.status==='skipped').length,telegram_message_ids:Array.isArray(res.telegram_message_ids)?res.telegram_message_ids:publishedRows.map(r=>r.telegram_message_id),remaining_daily_budget:Number.isInteger(res.remaining_daily_budget)?res.remaining_daily_budget:null,stop_reason:res.stop_reason||null,failure_reason:null,results:res.results}}];`},2);
for(const a of ['Manual Trigger','Schedule Trigger'])connect(w,a,'Source Configuration');
connect(w,'Source Configuration','Synthetic Mode');
connect(w,'Synthetic Mode','Synthetic Preview',0);
connect(w,'Synthetic Mode','Production Acceptance Gate',1);
const pubChain=['Production Acceptance Gate','Techmeme Access Gate','Fetch Techmeme RSS','Normalize Filter Prepare Batch','Publish via Coordinator','Validate Coordinator Response'];
for(let i=0;i<pubChain.length-1;i++)connect(w,pubChain[i],pubChain[i+1]);

// WF-02 — TrendRelay Error Handler (preserved unchanged; Operational Alert remains disabled)
const e=workflow('WF-02 — TrendRelay Error Handler');
node(e,'Error Trigger','errorTrigger',{});
node(e,'Sanitized Alert','code',{jsCode:`const input=$input.first().json; const state=$getWorkflowStaticData('global'); const now=Date.now(); if(now-(state.lastAlert||0)<3600000)return []; state.lastAlert=now; return [{json:{text:'TrendRelay: publisher execution failed. Review the n8n execution list. Pending sends require delivery reconciliation before retry.',execution_id:String(input.execution?.id||'unknown').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,80),recorded_at:new Date(now).toISOString()}}];`},2);
node(e,'Record Sanitized Incident','dataTable',{resource:'row',operation:'insert',dataTableId:{__rl:true,value:'YOUR_DATA_TABLE_ID',mode:'id'},columns:{mappingMode:'autoMapInputData',value:{},schema:[]},options:{}},1);
node(e,'Operational Alert','telegram',{resource:'message',operation:'sendMessage',chatId:'YOUR_OPERATIONS_CHAT_ID',text:'={{ $("Sanitized Alert").first().json.text }}',additionalFields:{appendAttribution:false}},1.2,{retryOnFail:false,disabled:true});
connect(e,'Error Trigger','Sanitized Alert');connect(e,'Sanitized Alert','Record Sanitized Incident');connect(e,'Record Sanitized Incident','Operational Alert');

// WF-03 — TrendRelay Retention Maintenance (Coordinator-authoritative TTL & erasure boundary)
const m=workflow('WF-03 — TrendRelay Retention Maintenance');
node(m,'Manual Trigger','manualTrigger',{});
node(m,'Schedule Trigger','scheduleTrigger',{rule:{interval:[{field:'hours',hoursInterval:1}]}},1.2,{disabled:true});
node(m,'Maintenance Configuration','code',{jsCode:lib+`const c=${JSON.stringify(config)}; modules['techmeme-adapter'].techmemeMaintenanceGate(c); if(typeof c.coordinator_url!=='string'||!c.coordinator_url.startsWith('https://'))throw Error('COORDINATOR_HTTPS_REQUIRED'); return [{json:c}];`},2);
node(m,'Prepare Retention Request','code',{jsCode:`const nowSec=Math.floor(Date.now()/1000); const execId=String(typeof $execution!=='undefined'&&$execution?.id?$execution.id:'manual').replace(/[^A-Za-z0-9_.:-]/g,'').slice(0,48); return [{json:{timestamp_sec:String(nowSec),request_id:'wf03-'+execId+'-'+nowSec,owner_id:'wf03-'+execId,body:{max_batch:10}}}];`},2);
node(m,'Run Retention via Coordinator','httpRequest',coordinatorHttpParams('={{ $("Maintenance Configuration").first().json.coordinator_url + "/v1/retention/run" }}',config.coordinator_timeout_ms),4.2,{retryOnFail:false});
node(m,'Validate Retention Response','code',{jsCode:`const res=$input.first().json; if(!res||res.ok!==true||!Array.isArray(res.retired_ids)){const code=typeof res?.error==='string'?res.error.replace(/[^A-Z0-9_]/g,'').slice(0,64):'COORDINATOR_RETENTION_UNCERTAIN'; throw Error(code);} return [{json:{ok:true,operation_id:res.operation_id,purged_retired_rows:res.purged_retired_rows||0,retired_count:res.retired_ids.length,retired_ids:res.retired_ids}}];`},2);
for(const a of ['Manual Trigger','Schedule Trigger'])connect(m,a,'Maintenance Configuration');
const retChain=['Maintenance Configuration','Prepare Retention Request','Run Retention via Coordinator','Validate Retention Response'];
for(let i=0;i<retChain.length-1;i++)connect(m,retChain[i],retChain[i+1]);

// WF-04 — TrendRelay Synthetic Coordinator Test (Coordinator-controlled; zero direct Telegram credential)
const smoke=workflow('WF-04 — TrendRelay Synthetic Telegram Test');
node(smoke,'Manual Trigger','manualTrigger',{});
node(smoke,'Build Synthetic QA Request','code',{jsCode:`const nowMs=Date.now(); const nowSec=Math.floor(nowMs/1000); const execId=String(typeof $execution!=='undefined'&&$execution?.id?$execution.id:'manual').replace(/[^A-Za-z0-9_.:-]/g,'').slice(0,48); const iso1=new Date(nowMs-600000).toISOString(); const iso2=new Date(nowMs-900000).toISOString(); const iso3=new Date(nowMs-1200000).toISOString(); return [{json:{timestamp_sec:String(nowSec),request_id:'wf04-'+execId+'-'+nowSec,owner_id:'wf04-'+execId,body:{synthetic:true,items:[{title:'[DEMO] Synthetic Demo — Next-Generation AI Accelerator Introduces Improved Energy Efficiency (Fictional Demo)',link:'https://www.techmeme.com/000000/p921#a000000p921',guid:'https://www.techmeme.com/000000/p921#a000000p921',isoDate:iso1,content:'<P><B><A href="https://example.com/demo/ai-accelerator-efficiency?id=921&utm_source=demo">AI Accelerator Demo</A></B></P>'},{title:'[DEMO] Synthetic Demo — New Open-Source Framework Simplifies Embedded Systems Development (Fictional Demo)',link:'https://www.techmeme.com/000000/p922#a000000p922',guid:'https://www.techmeme.com/000000/p922#a000000p922',isoDate:iso2,content:'<P><B><A href="https://example.com/demo/embedded-open-source-framework?id=922&utm_source=demo">Embedded Framework Demo</A></B></P>'},{title:'[DEMO] Synthetic Demo — Researchers Explore Advanced Battery Technologies for Portable Devices (Fictional Demo)',link:'https://www.techmeme.com/000000/p923#a000000p923',guid:'https://www.techmeme.com/000000/p923#a000000p923',isoDate:iso3,content:'<P><A href="https://www.techmeme.com/000000/p923#a000000p923">Permalink</A> Fictional Techmeme-only demo item</P>'}]}}}];`},2);
node(smoke,'Publish Synthetic via Coordinator','httpRequest',coordinatorHttpParams(config.coordinator_url+'/v1/publish',config.coordinator_timeout_ms),4.2,{retryOnFail:false});
node(smoke,'Validate Coordinator Response','code',{jsCode:`const res=$input.first().json; if(!res||res.ok!==true||res.synthetic!==true||!Array.isArray(res.results)){const code=typeof res?.error==='string'?res.error.replace(/[^A-Z0-9_]/g,'').slice(0,64):'COORDINATOR_SMOKE_UNCERTAIN'; throw Error(code);} return [{json:{synthetic:true,operation_id:res.operation_id,results:res.results}}];`},2);
connect(smoke,'Manual Trigger','Build Synthetic QA Request');
connect(smoke,'Build Synthetic QA Request','Publish Synthetic via Coordinator');
connect(smoke,'Publish Synthetic via Coordinator','Validate Coordinator Response');

fs.mkdirSync(path.join(root,'workflows'),{recursive:true});
for(const [file,data]of [['news-publisher',w],['error-handler',e],['retention-maintenance',m],['telegram-smoke-test',smoke]])fs.writeFileSync(path.join(root,'workflows',file+'.json'),JSON.stringify(data,null,2)+'\n');
module.exports={bundle};
if(require.main===module)console.log('Built 4 inactive workflows; schedules and operational alert disabled.');
