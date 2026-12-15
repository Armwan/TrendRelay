'use strict';
const {safeUrl,articleKey}=require('./url-utils');

const OFFICIAL_FEED_URL='https://www.techmeme.com/feed.xml';
const MAX_XML_BYTES=512*1024;
const MAX_ITEMS=100;
const MAX_TITLE_LENGTH=1000;
const MAX_DESCRIPTION_LENGTH=20000;
const MAX_URL_LENGTH=2048;

function isTechmemeUrl(value){
 const u=safeUrl(value);
 if(!u)return false;
 const m=/^https:\/\/([a-z0-9.-]+)(?::[0-9]+)?(\/[^?#]*)?/i.exec(u);
 if(!m)return false;
 const host=m[1].toLowerCase();
 return host==='techmeme.com'||host==='www.techmeme.com';
}

function isOfficialFeedUrl(value){
 return safeUrl(value)===OFFICIAL_FEED_URL;
}

function techmemeAccessGate(config){
 if(!config||config.source_type!=='techmeme_rss'||!isOfficialFeedUrl(config.feed_url))throw Error('INVALID_TECHMEME_CONFIG');
 if(config.techmeme_access_approved!==true)throw Error('TECHMEME_ACCESS_REQUIRED');
 return {feed_url:OFFICIAL_FEED_URL};
}

const MIN_RETENTION_DRAIN_MS=24*3600000;

function checkOperatingWindow(config,now=Date.now(),phase='publish'){
 const win=config?.operating_window;
 if(!win||typeof win!=='object'||win.enabled!==true)throw Error('OPERATING_WINDOW_NOT_ENABLED');
 const startMs=typeof win.start_at_utc==='string'&&/Z$/.test(win.start_at_utc)?Date.parse(win.start_at_utc):NaN;
 const pubEndRaw=typeof win.publish_end_at_utc==='string'?win.publish_end_at_utc:null;
 const maintEndRaw=typeof win.maintenance_end_at_utc==='string'?win.maintenance_end_at_utc:null;
 const pubEndMs=pubEndRaw&&/Z$/.test(pubEndRaw)?Date.parse(pubEndRaw):NaN;
 const maintEndMs=maintEndRaw&&/Z$/.test(maintEndRaw)?Date.parse(maintEndRaw):NaN;
 if(!Number.isFinite(startMs)||!Number.isFinite(pubEndMs)||!Number.isFinite(maintEndMs)||pubEndMs<=startMs)throw Error('INVALID_OPERATING_WINDOW');
 if(maintEndMs-pubEndMs<MIN_RETENTION_DRAIN_MS)throw Error('RETENTION_DRAIN_WINDOW_TOO_SHORT');
 if(!Number.isInteger(win.configured_budget_executions)||win.configured_budget_executions<=0)throw Error('INVALID_EXECUTION_BUDGET');
 if(!Number.isFinite(win.safety_margin_percent)||win.safety_margin_percent<0||win.safety_margin_percent>=100)throw Error('INVALID_EXECUTION_BUDGET');
 if(now<startMs)throw Error('OPERATING_WINDOW_NOT_STARTED');
 if(phase==='publish'&&now>=pubEndMs)throw Error('OPERATING_WINDOW_PUBLISH_EXPIRED');
 if(now>=maintEndMs)throw Error('OPERATING_WINDOW_EXPIRED');
 return {
  start_at_utc:win.start_at_utc,
  publish_end_at_utc:pubEndRaw,
  maintenance_end_at_utc:maintEndRaw,
  configured_budget_executions:win.configured_budget_executions,
  remaining_ms:(phase==='publish'?pubEndMs:maintEndMs)-now
 };
}

function hasSourceUseBasis(config){
 return config.techmeme_redistribution_approved===true||config.techmeme_limited_use_approved===true;
}

function techmemeProductionGate(config,now=Date.now()){
 if(!config||config.source_type!=='techmeme_rss'||!isOfficialFeedUrl(config.feed_url))throw Error('INVALID_TECHMEME_CONFIG');
 const required=['techmeme_access_approved','deletion_process_verified','single_writer_verified','quota_verified','telegram_verified'];
 if(!hasSourceUseBasis(config)||!required.every(k=>config[k]===true))throw Error('PRODUCTION_ACCEPTANCE_REQUIRED');
 checkOperatingWindow(config,now,'publish');
}

function techmemeMaintenanceGate(config,now=Date.now()){
 if(!config||config.source_type!=='techmeme_rss'||!isOfficialFeedUrl(config.feed_url))throw Error('INVALID_TECHMEME_CONFIG');
 const required=['techmeme_access_approved','quota_verified','single_writer_verified'];
 if(!hasSourceUseBasis(config)||!required.every(k=>config[k]===true))throw Error('MAINTENANCE_ACCEPTANCE_REQUIRED');
 checkOperatingWindow(config,now,'maintenance');
}

function decodeEntities(text){
 return String(text)
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
  .replace(/&#x([0-9a-f]+);/gi,(_,hex)=>{const cp=parseInt(hex,16);return Number.isFinite(cp)&&cp>=0x20&&cp<=0x10ffff?String.fromCodePoint(cp):'';})
  .replace(/&#([0-9]+);/g,(_,dec)=>{const cp=parseInt(dec,10);return Number.isFinite(cp)&&cp>=0x20&&cp<=0x10ffff?String.fromCodePoint(cp):'';})
  .replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
}

function canonicalToken(url){
 const m=/^https:\/\/(?:www\.)?techmeme\.com\/(\d{6}\/p\d+)(?:[/?#]|$)/i.exec(url);
 return m?m[1].toLowerCase():null;
}

function extractTechmemeIdentity(guidValue,linkValue){
 const rawGuid=typeof guidValue==='string'?guidValue.trim():'';
 const rawLink=typeof linkValue==='string'?linkValue.trim():'';
 if(rawGuid.length>MAX_URL_LENGTH||rawLink.length>MAX_URL_LENGTH)return null;
 const guidUrl=rawGuid&&isTechmemeUrl(rawGuid)?safeUrl(rawGuid):null;
 const linkUrl=rawLink&&isTechmemeUrl(rawLink)?safeUrl(rawLink):null;
 if(rawGuid&&!guidUrl)return null;
 if(rawLink&&!linkUrl)return null;
 if(!guidUrl&&!linkUrl)return null;
 const guidTok=guidUrl?canonicalToken(guidUrl):null;
 const linkTok=linkUrl?canonicalToken(linkUrl):null;
 if(guidTok&&linkTok&&guidTok!==linkTok)return null;
 if(guidUrl&&linkUrl&&!guidTok&&!linkTok&&articleKey(guidUrl)!==articleKey(linkUrl))return null;
 const token=guidTok||linkTok;
 const discussionUrl=linkUrl||guidUrl;
 if(token)return {post_id:'techmeme:'+token,discussion_url:discussionUrl};
 const fallbackKey=articleKey(guidUrl||linkUrl);
 if(!fallbackKey)return null;
 return {post_id:'techmeme:url:'+fallbackKey,discussion_url:discussionUrl};
}

function extractArticleUrl(html){
 if(typeof html!=='string'||!html.trim()||html.length>MAX_DESCRIPTION_LENGTH)return null;
 const unescaped=decodeEntities(html);
 // Only accept an external link reliably associated with the primary headline (<B><A href="...">).
 const boldAnchorRe=/<b(?:\s[^>]*)?>\s*<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>[\s\S]*?<\/a>\s*<\/b>/gi;
 const candidates=new Set();
 for(const m of unescaped.matchAll(boldAnchorRe)){
  const raw=(m[1]||m[2]||'').trim();
  if(!raw||raw.length>MAX_URL_LENGTH)continue;
  const cleaned=safeUrl(raw);
  if(!cleaned||isTechmemeUrl(cleaned))continue;
  candidates.add(cleaned);
 }
 if(candidates.size!==1)return null;
 return [...candidates][0];
}

function parseTimestamp(item){
 const hasPub=typeof item.pubDate==='string'&&item.pubDate.trim().length>0;
 const hasIso=typeof item.isoDate==='string'&&item.isoDate.trim().length>0;
 if(!hasPub&&!hasIso)return null;
 const pubTs=hasPub?Date.parse(item.pubDate.trim()):null;
 const isoTs=hasIso?Date.parse(item.isoDate.trim()):null;
 if(hasPub&&!Number.isFinite(pubTs))return null;
 if(hasIso&&!Number.isFinite(isoTs))return null;
 if(hasPub&&hasIso&&Math.abs(pubTs-isoTs)>60000)return null;
 return hasIso?isoTs:pubTs;
}

function normalizeItems(items){
 if(!Array.isArray(items)||items.length>MAX_ITEMS)throw Error('TECHMEME_INVALID_FEED');
 const out=[];
 for(const item of items){
  if(!item||typeof item!=='object'||Array.isArray(item))continue;
  const rawTitle=typeof item.title==='string'?item.title.trim():'';
  if(!rawTitle||rawTitle.length>MAX_TITLE_LENGTH)continue;
  const identity=extractTechmemeIdentity(item.guid,item.link);
  if(!identity)continue;
  const publishedAt=parseTimestamp(item);
  if(publishedAt===null)continue;
  const rawContent=typeof item.content==='string'?item.content:(typeof item.description==='string'?item.description:'');
  if(rawContent.length>MAX_DESCRIPTION_LENGTH)continue;
  const articleUrl=extractArticleUrl(rawContent);
  out.push({
   source:'techmeme_rss',
   post_id:identity.post_id,
   title:rawTitle,
   article_url:articleUrl,
   article_key:articleUrl?articleKey(articleUrl):null,
   discussion_url:identity.discussion_url,
   score:null,
   comments:null,
   published_at:publishedAt
  });
 }
 return out;
}

function filterItems(items,config,now=Date.now()){
 const maxAgeHours=config?.filters?.max_age_hours;
 if(!Array.isArray(items)||!Number.isFinite(maxAgeHours)||maxAgeHours<=0)throw Error('INVALID_TECHMEME_FILTER');
 const maxAgeMs=maxAgeHours*3600000;
 return items
  .filter(p=>p&&p.source==='techmeme_rss'&&Number.isFinite(p.published_at)&&now>=p.published_at&&now-p.published_at<=maxAgeMs)
  .sort((a,b)=>b.published_at-a.published_at||a.post_id.localeCompare(b.post_id));
}

function parseRssXml(xml){
 if(typeof xml!=='string'||!xml.trim())throw Error('TECHMEME_INVALID_XML');
 if(xml.length>MAX_XML_BYTES)throw Error('TECHMEME_FEED_TOO_LARGE');
 if(/<!\s*(?:DOCTYPE|ENTITY)\b|<\?\s*xml-stylesheet\b/i.test(xml))throw Error('TECHMEME_UNSAFE_XML');
 if(!/<rss\b[^>]*>[\s\S]*<channel\b[^>]*>[\s\S]*<\/channel>[\s\S]*<\/rss>/i.test(xml))throw Error('TECHMEME_INVALID_XML');
 const matches=[...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
 if(matches.length>MAX_ITEMS)throw Error('TECHMEME_INVALID_FEED');
 const tag=(block,name)=>{
  const m=new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`,'i').exec(block);
  return m?decodeEntities(m[1]).trim():'';
 };
 return matches.map(m=>({
  title:tag(m[1],'title'),
  link:tag(m[1],'link'),
  guid:tag(m[1],'guid'),
  pubDate:tag(m[1],'pubDate'),
  description:tag(m[1],'description'),
  content:tag(m[1],'description')
 }));
}

module.exports={
 OFFICIAL_FEED_URL,
 MAX_XML_BYTES,
 MAX_ITEMS,
 MAX_TITLE_LENGTH,
 MAX_DESCRIPTION_LENGTH,
 isTechmemeUrl,
 isOfficialFeedUrl,
 techmemeAccessGate,
 checkOperatingWindow,
 techmemeProductionGate,
 techmemeMaintenanceGate,
 extractTechmemeIdentity,
 extractArticleUrl,
 normalizeItems,
 filterItems,
 parseRssXml
};
