import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/event.js';
import { onRequestGet } from '../functions/api/stats.js';

function req(body) { return new Request('https://mediafetch.test/api/event', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body) }); }
test('event endpoint rejects unknown event types', async () => {
  const r = await onRequestPost({ request:req({type:'admin_login',platform:'other'}), env:{ DB:{} } });
  assert.equal(r.status, 400);
});
test('event endpoint reports missing D1 binding honestly', async () => {
  const r = await onRequestPost({ request:req({type:'page_view',platform:'other'}), env:{} });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'analytics_unavailable');
});
test('event endpoint stores only allowlisted fields', async () => {
  let sql='', values=[];
  const DB={prepare(q){sql=q;return {bind(...v){values=v;return {run:async()=>({success:true})}}}}};
  const r=await onRequestPost({request:req({type:'link_check',platform:'youtube',url:'https://secret.example/path',ip:'1.2.3.4'}),env:{DB}});
  assert.equal(r.status,202); assert.match(sql,/event_type, platform, country, device/); assert.deepEqual(values,['link_check','youtube','unknown','unknown']);
});
test('stats endpoint fails closed when D1 is not configured', async()=>{
  const r=await onRequestGet({env:{}}); assert.equal(r.status,503);
});

test('event endpoint stores only coarse country and device metadata', async()=>{
  let values=[]; const DB={prepare(){return {bind(...v){values=v;return {run:async()=>({success:true})}}}}};
  const request=new Request('https://mediafetch.test/api/event',{method:'POST',headers:{'content-type':'application/json','user-agent':'Mozilla/5.0 (Linux; Android 15) Mobile'},body:JSON.stringify({type:'page_view',platform:'other',url:'https://private.example/secret',ip:'203.0.113.9'})});
  request.cf={country:'SD'}; const r=await onRequestPost({request,env:{DB}});
  assert.equal(r.status,202); assert.deepEqual(values,['page_view','other','SD','mobile']);
});
