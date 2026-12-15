'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const fs=require('node:fs'),path=require('node:path');
const tm=require('../scripts/techmeme-adapter');
const {selectPosts}=require('../scripts/deduplicate');
const {formatMessage,formatTechmemeMessage}=require('../scripts/format-message');
const {shouldDeleteTechmeme,evaluateTechmemeRetention}=require('../scripts/maintenance');
const config=require('../config/techmeme.example.json');
const structuredFixture=require('./fixtures/sample-items.json');
const xmlFixture=fs.readFileSync(path.join(__dirname,'fixtures/sample-feed.xml'),'utf8');

const now=Date.UTC(2026,11,14,17,0,0);
const freshItems=()=>structuredClone(structuredFixture);

test('Techmeme: valid structured RSS items and synthetic XML fixture normalize consistently',()=>{
 const fromObjects=tm.normalizeItems(freshItems());
 const fromXml=tm.normalizeItems(tm.parseRssXml(xmlFixture));
 assert.equal(fromObjects.length,2);
 assert.equal(fromXml.length,2);
 assert.deepEqual(fromXml,fromObjects);
 assert.equal(fromObjects[0].source,'techmeme_rss');
 assert.equal(fromObjects[0].post_id,'techmeme:261214/p01');
 assert.equal(fromObjects[0].title,structuredFixture[0].title);
 assert.equal(fromObjects[0].article_url,'https://example.com/news/synthetic-release?id=42&utm_source=techmeme');
 assert.equal(fromObjects[0].article_key,'https://example.com/news/synthetic-release?id=42');
 assert.equal(fromObjects[0].discussion_url,'https://www.techmeme.com/261214/p01#a261214p01');
 assert.equal(fromObjects[0].score,null);
 assert.equal(fromObjects[0].comments,null);
 assert.equal(fromObjects[1].post_id,'techmeme:261214/p02');
 assert.equal(fromObjects[1].article_url,null);
 assert.equal(fromObjects[1].article_key,null);
});

test('Techmeme: deterministic identifier fallback when canonical YYMMDD/pNN token is absent',()=>{
 const item={
  title:'Special Techmeme Note (Staff)',
  link:'https://www.techmeme.com/story/special-update?utm_source=rss#top',
  guid:'https://www.techmeme.com/story/special-update#top',
  isoDate:'2026-12-14T16:30:00.000Z',
  content:'<P>Summary text</P>'
 };
 const [norm]=tm.normalizeItems([item]);
 assert.equal(norm.post_id,'techmeme:url:https://www.techmeme.com/story/special-update');
 assert.equal(norm.discussion_url,'https://www.techmeme.com/story/special-update?utm_source=rss#top');
 // Same canonical URL produces identical fallback ID
 const [norm2]=tm.normalizeItems([{...item,link:'https://www.techmeme.com/story/special-update',guid:'https://www.techmeme.com/story/special-update'}]);
 assert.equal(norm2.post_id,norm.post_id);
});

test('Techmeme: GUID and permalink consistency and non-Techmeme permalink rejection',()=>{
 const base=freshItems()[0];
 // Conflicting canonical story IDs rejected
 assert.equal(tm.normalizeItems([{...base,guid:'https://www.techmeme.com/000000/p99#a000000p99'}]).length,0);
 // Non-Techmeme permalink or GUID rejected
 assert.equal(tm.normalizeItems([{...base,link:'https://evil.example/261214/p01',guid:'https://evil.example/261214/p01'}]).length,0);
 // HTTP (non-HTTPS) Techmeme permalink rejected
 assert.equal(tm.normalizeItems([{...base,link:'http://www.techmeme.com/261214/p01',guid:'http://www.techmeme.com/261214/p01'}]).length,0);
 // Valid single GUID without link still works
 const [guidOnly]=tm.normalizeItems([{...base,link:''}]);
 assert.equal(guidOnly.post_id,'techmeme:261214/p01');
});

test('Techmeme: original title preserved verbatim without rewriting or invented metrics',()=>{
 const rawTitle='Exact <Original> & "Quoted" Headline (Jane Reporter/Tech Journal)';
 const [norm]=tm.normalizeItems([{...freshItems()[0],title:'  '+rawTitle+'  '}]);
 assert.equal(norm.title,rawTitle);
 assert.equal(norm.score,null);
 assert.equal(norm.comments,null);
});

test('Techmeme: reliable article URL extraction ignores unrelated links and falls back on ambiguity',()=>{
 const base=freshItems()[0];
 // Unrelated non-bold commentary link is NOT selected as original article URL
 const unrelated={...base,content:'<P><A href="https://example.org/commentary">Related blog</A> plain text</P>'};
 assert.equal(tm.normalizeItems([unrelated])[0].article_url,null);
 // Conflicting multiple bold headline links fall back to null (Layout B)
 const ambiguous={...base,content:'<B><A href="https://a.example.com/1">One</A></B> <B><A href="https://b.example.com/2">Two</A></B>'};
 assert.equal(tm.normalizeItems([ambiguous])[0].article_url,null);
 // Bold link pointing to Techmeme itself is not treated as an external article
 const selfLink={...base,content:'<B><A href="https://www.techmeme.com/261214/p01">Self</A></B>'};
 assert.equal(tm.normalizeItems([selfLink])[0].article_url,null);
 // Unsafe external URL inside bold link is rejected -> null
 for(const bad of ['javascript:alert(1)','data:text/html,hi','https://user:pass@example.com/a','ftp://example.com/a']){
  const item={...base,content:`<B><A href="${bad}">Bad</A></B>`};
  assert.equal(tm.normalizeItems([item])[0].article_url,null);
 }
});

test('Techmeme: missing, malformed, inconsistent, future and expired timestamps handled fail-closed',()=>{
 const base=freshItems()[0];
 assert.equal(tm.normalizeItems([{...base,pubDate:'',isoDate:''}]).length,0);
 assert.equal(tm.normalizeItems([{...base,pubDate:'not-a-date',isoDate:''}]).length,0);
 // Conflicting pubDate vs isoDate rejected
 assert.equal(tm.normalizeItems([{...base,pubDate:'Mon, 14 Dec 2026 09:00:00 -0500',isoDate:'2026-12-14T16:30:00.000Z'}]).length,0);
 // Expired (>24h) and future (>now) rejected by filterItems
 const items=tm.normalizeItems(freshItems());
 items[0].published_at=now-25*3600000;
 items[1].published_at=now+60000;
 assert.equal(tm.filterItems(items,config,now).length,0);
 // Deterministic newest-first ordering with post_id tie-breaker
 const sameTs=tm.normalizeItems(freshItems()).map(p=>({...p,published_at:now-3600000}));
 const ordered=tm.filterItems([sameTs[1],sameTs[0]],config,now);
 assert.deepEqual(ordered.map(p=>p.post_id),['techmeme:261214/p01','techmeme:261214/p02']);
});

test('Techmeme: oversized inputs, malformed structures and unsafe XML constructs fail closed',()=>{
 for(const bad of [null,{},'string',123])assert.throws(()=>tm.normalizeItems(bad),/TECHMEME_INVALID_FEED/);
 const tooMany=Array.from({length:tm.MAX_ITEMS+1},()=>freshItems()[0]);
 assert.throws(()=>tm.normalizeItems(tooMany),/TECHMEME_INVALID_FEED/);
 // Oversized title or description item is dropped
 const base=freshItems()[0];
 assert.equal(tm.normalizeItems([{...base,title:'A'.repeat(tm.MAX_TITLE_LENGTH+1)}]).length,0);
 assert.equal(tm.normalizeItems([{...base,content:'x'.repeat(tm.MAX_DESCRIPTION_LENGTH+1)}]).length,0);
 // Unsafe or oversized XML rejected
 assert.throws(()=>tm.parseRssXml('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "bad">]><rss><channel></channel></rss>'),/TECHMEME_UNSAFE_XML/);
 assert.throws(()=>tm.parseRssXml('<?xml version="1.0"?><?xml-stylesheet href="x"?><rss><channel></channel></rss>'),/TECHMEME_UNSAFE_XML/);
 assert.throws(()=>tm.parseRssXml('<rss><channel>'+'a'.repeat(tm.MAX_XML_BYTES+10)+'</channel></rss>'),/TECHMEME_FEED_TOO_LARGE/);
 assert.throws(()=>tm.parseRssXml('<html><body>not rss</body></html>'),/TECHMEME_INVALID_XML/);
});

test('Techmeme: duplicate post IDs, equivalent article URLs, cycle cap and UTC daily limit',()=>{
 const items=tm.filterItems(tm.normalizeItems(freshItems()),config,now);
 // Duplicate post_id including pending reservation
 assert.equal(selectPosts(items,[{post_id:items[0].post_id,publication_status:'pending'}],config,now).length,1);
 assert.equal(selectPosts([items[0],items[0]],[],config,now).length,1);
 // Equivalent article URL with different post_id and tracking params
 const dupArticle={...items[0],post_id:'techmeme:000000/p99',article_key:items[0].article_key};
 assert.equal(selectPosts([items[0],dupArticle],[],config,now).length,1);
 assert.equal(selectPosts([items[0]],[{article_key:items[0].article_key}],config,now).length,0);
 // Cycle limit (3)
 const four=[0,1,2,3].map(i=>({...items[1],post_id:`techmeme:261214/p1${i}`}));
 assert.equal(selectPosts(four,[],config,now).length,3);
 // UTC daily limit (30 including retired/pending rows)
 const used29=Array.from({length:29},()=>({reserved_at:new Date(now).toISOString(),publication_status:'retired'}));
 assert.equal(selectPosts(items,used29,config,now).length,1);
 used29.push(used29[0]);
 assert.equal(selectPosts(items,used29,config,now).length,0);
});

test('Techmeme: Telegram formatter supports Layout A, Layout B, bold headline, Asia/Tehran date, publisher attribution, HTML escaping and no Reddit fields',()=>{
 const items=tm.normalizeItems(freshItems());
 // Layout A: 2 buttons (Read Original Article + View on Techmeme), no synthetic label on real message
 const msgA=formatMessage(items[0],false);
 assert.equal(msgA.parse_mode,'HTML');
 assert.equal(msgA.disable_web_page_preview,true);
 assert(!/SYNTHETIC TEST/.test(msgA.text));
 assert.match(msgA.text,/<b>Synthetic Techmeme Headline &lt;demo&gt; &amp; Release Notes \(Alex Example\/Example Tech\)<\/b>/);
 assert.match(msgA.text,/📰 Publisher: Example Tech · via Techmeme/);
 assert.match(msgA.text,/🕒 Published: 14 Dec 2026, 20:00 IRST \(Asia\/Tehran\)/);
 assert(!/\.\d{3}Z/.test(msgA.text));
 assert(!/Score:|Comments:|r\//.test(msgA.text));
 assert.deepEqual(msgA.reply_markup.inline_keyboard,[
  [{text:'Read Original Article',url:items[0].article_url}],
  [{text:'View on Techmeme',url:items[0].discussion_url}]
 ]);
 // Layout B: 1 button (View on Techmeme), synthetic label preserved
 const msgB=formatTechmemeMessage(items[1],true);
 assert.match(msgB.text,/SYNTHETIC TEST/);
 assert.match(msgB.text,/<b>/);
 assert.deepEqual(msgB.reply_markup.inline_keyboard,[
  [{text:'View on Techmeme',url:items[1].discussion_url}]
 ]);
 // Unsafe URL rejected by formatter
 assert.throws(()=>formatMessage({...items[0],discussion_url:'javascript:alert(1)'}),/INVALID_PUBLISH_URL/);
 assert.throws(()=>formatMessage({...items[0],article_url:'javascript:alert(1)'}),/INVALID_PUBLISH_URL/);
});

test('Techmeme: fail-closed access, redistribution, production and maintenance gates reject unrelated flags',()=>{
 // Defaults are all false
 assert.equal(config.source_type,'techmeme_rss');
 assert.equal(config.feed_url,'https://www.techmeme.com/feed.xml');
 assert.equal(config.techmeme_access_approved,false);
 assert.equal(config.techmeme_redistribution_approved,false);
 assert.equal(config.techmeme_limited_use_approved,false);
 assert.equal(config.deletion_process_verified,false);
 assert.equal(config.single_writer_verified,false);
 assert.equal(config.quota_verified,false);
 assert.equal(config.telegram_verified,false);
 // Setting unrelated source approval flags MUST NOT unlock Techmeme
 const unrelatedOnly={...config,other_source_approved:true,redistribution_approved:true};
 assert.throws(()=>tm.techmemeAccessGate(unrelatedOnly),/TECHMEME_ACCESS_REQUIRED/);
 assert.throws(()=>tm.techmemeProductionGate(unrelatedOnly),/PRODUCTION_ACCEPTANCE_REQUIRED/);
 assert.throws(()=>tm.techmemeMaintenanceGate(unrelatedOnly),/MAINTENANCE_ACCEPTANCE_REQUIRED/);
 // Truthy string rejected
 assert.throws(()=>tm.techmemeAccessGate({...config,techmeme_access_approved:'true'}),/TECHMEME_ACCESS_REQUIRED/);
 // Non-official feed URL rejected
 assert.throws(()=>tm.techmemeAccessGate({...config,techmeme_access_approved:true,feed_url:'https://evil.example/feed.xml'}),/INVALID_TECHMEME_CONFIG/);
 // Valid read-only access gate succeeds independently of redistribution
 assert.deepEqual(tm.techmemeAccessGate({...config,techmeme_access_approved:true}),{feed_url:'https://www.techmeme.com/feed.xml'});
 // Production gate requires every boolean flag AND an active valid operating_window
 const activeWindow={enabled:true,start_at_utc:'2026-12-14T00:00:00.000Z',publish_end_at_utc:'2026-12-20T00:00:00.000Z',maintenance_end_at_utc:'2026-12-21T01:00:00.000Z',configured_budget_executions:745,safety_margin_percent:10};
 const full={...config,techmeme_access_approved:true,techmeme_redistribution_approved:true,deletion_process_verified:true,single_writer_verified:true,quota_verified:true,telegram_verified:true,operating_window:activeWindow};
 tm.techmemeProductionGate(full,now);
 tm.techmemeMaintenanceGate(full,now);
 assert.throws(()=>tm.techmemeProductionGate({...full,operating_window:undefined},now),/OPERATING_WINDOW_NOT_ENABLED/);
 assert.throws(()=>tm.techmemeMaintenanceGate({...full,operating_window:{...activeWindow,enabled:false}},now),/OPERATING_WINDOW_NOT_ENABLED/);
 for(const k of ['techmeme_access_approved','techmeme_redistribution_approved','deletion_process_verified','single_writer_verified','quota_verified','telegram_verified']){
  assert.throws(()=>tm.techmemeProductionGate({...full,[k]:false},now),/PRODUCTION_ACCEPTANCE_REQUIRED/);
 }
});

test('Techmeme: TTL-only retention ignores rolling RSS disappearance and protects uncertain deliveries',()=>{
 // Active record (<24h) is NOT deleted even if it rolled out of feed.xml
 const recent={id:1,post_id:'techmeme:261214/p01',reserved_at:new Date(now-6*3600000).toISOString(),telegram_message_id:'10'};
 assert.equal(shouldDeleteTechmeme(recent,now),false);
 assert.equal(evaluateTechmemeRetention(recent,now).remove,false);
 // Expired record (>=24h) with confirmed message_id is marked for deletion
 const expired={...recent,reserved_at:new Date(now-24*3600000).toISOString()};
 assert.equal(shouldDeleteTechmeme(expired,now),true);
 assert.equal(evaluateTechmemeRetention(expired,now).remove,true);
 // Expired pending/uncertain record without telegram_message_id fails closed
 const uncertain={...expired,telegram_message_id:''};
 assert.throws(()=>evaluateTechmemeRetention(uncertain,now),/RECONCILE_UNCERTAIN_DELIVERY_BEFORE_RETENTION/);
 // Invalid timestamp fails closed
 assert.throws(()=>shouldDeleteTechmeme({reserved_at:'invalid'},now),/REVALIDATION_FAILED/);
});

test('Techmeme: generated WF-01 and WF-03 Coordinator-backed graphs, parameters, connections and gates are valid and safe',()=>{
 require('../scripts/build-workflows');
 const wf01=JSON.parse(fs.readFileSync(path.join(__dirname,'../workflows/news-publisher.json'),'utf8'));
 const wf03=JSON.parse(fs.readFileSync(path.join(__dirname,'../workflows/retention-maintenance.json'),'utf8'));
 // WF-01 uses native rssFeedRead and routes publication through Coordinator /v1/publish (zero direct Telegram/Data Table)
 const rssNode=wf01.nodes.find(n=>n.name==='Fetch Techmeme RSS');
 assert(rssNode);
 assert.equal(rssNode.type,'n8n-nodes-base.rssFeedRead');
 assert.equal(rssNode.parameters.url,'={{ $json.feed_url }}');
 assert.equal(rssNode.parameters.options.ignoreSSL,false);
 assert.equal(rssNode.retryOnFail,false);
 assert(!wf01.nodes.some(n=>n.type==='n8n-nodes-base.telegram'));
 assert(!wf01.nodes.some(n=>n.type==='n8n-nodes-base.dataTable'));
 assert.equal(wf01.connections['Production Acceptance Gate'].main[0][0].node,'Techmeme Access Gate');
 assert.equal(wf01.connections['Techmeme Access Gate'].main[0][0].node,'Fetch Techmeme RSS');
 assert.equal(wf01.connections['Fetch Techmeme RSS'].main[0][0].node,'Normalize Filter Prepare Batch');
 assert.equal(wf01.connections['Normalize Filter Prepare Batch'].main[0][0].node,'Publish via Coordinator');
 assert.equal(wf01.connections['Publish via Coordinator'].main[0][0].node,'Validate Coordinator Response');
 // WF-03 routes retention through Coordinator /v1/retention/run (zero direct Telegram/Data Table)
 assert(!wf03.nodes.some(n=>n.type==='n8n-nodes-base.telegram'));
 assert(!wf03.nodes.some(n=>n.type==='n8n-nodes-base.dataTable'));
 assert.equal(wf03.connections['Maintenance Configuration'].main[0][0].node,'Prepare Retention Request');
 assert.equal(wf03.connections['Prepare Retention Request'].main[0][0].node,'Run Retention via Coordinator');
 assert.equal(wf03.connections['Run Retention via Coordinator'].main[0][0].node,'Validate Retention Response');
 const retHttp=wf03.nodes.find(n=>n.name==='Run Retention via Coordinator');
 assert.equal(retHttp.type,'n8n-nodes-base.httpRequest');
 assert.equal(retHttp.retryOnFail,false);
 assert.equal(retHttp.parameters.authentication,'genericCredentialType');
 assert.equal(retHttp.parameters.genericAuthType,'httpHeaderAuth');
});
