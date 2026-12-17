import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { openPlayer } from 'civ2agent-client';

const sid = 'player-session';
const info = {ok:true,protocol:6,player_view:1,execution_records:2,access:'player',record_mode:'managed'};
const packet = (id,result)=>JSON.stringify({jsonrpc:'2.0',id,result});
const tool = data=>({content:[{type:'text',text:JSON.stringify(data)}],isError:!data.ok});

async function gateway(t,reply,{role='player',initSid=sid,signal,onTool}={}) {
  const calls=[], audit=[], sessions=[];
  let removed=0;
  const host=createServer(async (req,res)=>{
    assert.equal(req.url,'/mcp');
    assert.equal(req.headers.authorization,'Bearer player');
    if (req.method==='HEAD') {
      res.writeHead(204,{'X-Civ2-Access':role}).end();
      return;
    }
    if (req.method==='DELETE') {
      assert.equal(req.headers['mcp-session-id'],sid);
      ++removed;
      res.writeHead(200).end();
      return;
    }
    const body=[];
    for await(const chunk of req) body.push(chunk);
    const {method,params,id}=JSON.parse(Buffer.concat(body));
    const json={'content-type':'application/json'};
    if (method==='initialize') {
      assert.equal(req.headers['mcp-session-id'],undefined);
      res.writeHead(200,{...json,...(initSid && {'mcp-session-id':initSid})})
        .end(packet(id,{protocolVersion:params.protocolVersion}));
      return;
    }
    assert.equal(req.headers['mcp-session-id'],sid);
    assert.equal(req.headers['mcp-protocol-version'],'2025-06-18');
    if (method==='notifications/initialized') {
      assert.equal(id,undefined);
      res.writeHead(202).end();
      return;
    }
    assert.equal(method,'tools/call');
    calls.push(params);
    if (params.name==='server_info') res.writeHead(200,json).end(packet(id,tool(info)));
    else await reply(res,id,params);
  });
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  t.after(()=>{host.close();host.closeAllConnections();});
  const args={url:'http://127.0.0.1:'+host.address().port,token:'player',signal,
    onSession:id=>sessions.push(id),
    onTool:async (name,phase,data)=>{
      await onTool?.(name,phase,data);
      audit.push([name,phase,data]);
    }};
  return {args,calls,audit,sessions,removed:()=>removed};
}

test('HEAD must prove player scope and initialize must supply a real session',async t=>{
  for (const fault of [{role:'admin'},{role:'unknown'},{initSid:''}]) {
    const m=await gateway(t,null,fault);
    await assert.rejects(openPlayer(m.args), /wrong_player_role|missing_player_session/);
    assert.deepEqual([m.calls,m.audit,m.sessions],[[],[],[]]);
  }
});

test('player transport validates its origin and token locally', async t=>{
  const {args}=await gateway(t);
  for (const url of ['https://user@example.org','file:///tmp/secret','http://example.org/mcp','http://example.org#secret'])
    await assert.rejects(openPlayer({...args,url}),/invalid gateway origin/);
  for (const token of ['',null,'admin\nBearer z'])
    await assert.rejects(openPlayer({...args,token}),/invalid_player_options/);
});

test('correlate fragmented SSE with progress, preserve in-band failures and serialize calls',async t=>{
  const modal={ok:false,error:'modal_open',effect:'unknown',request_id:'r-1',dispatched:true,reason:'请应答'};
  const m=await gateway(t,async (res,id)=>{
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
    res.write(': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r');
    const event=Buffer.from('\nevent: message\r\ndata: '+packet(id,tool(modal))+'\r\n\r\n');
    const i=event.indexOf('请')+1;
    res.write(event.subarray(0,i));
    await new Promise(resolve=>setImmediate(resolve));
    res.end(event.subarray(i));
  });
  const p=await openPlayer(m.args);
  assert.deepEqual(m.sessions,[sid]);
  await assert.rejects(p.call('claim'),/player_tool_denied/);
  assert.deepEqual(await p.call('server_info'),info);
  await assert.rejects(p.call('lifecycle_control'),/player_tool_denied/);
  const params={request_id:'r-1'};
  const write=p.call('end-turn',params);
  params.request_id='other';
  await assert.rejects(p.call('state'),/player_unavailable/);
  assert.deepEqual(await write,modal);
  assert.equal(m.calls[1].arguments.request_id,'r-1');
  assert.deepEqual(m.audit.slice(2),[['end-turn','started',undefined],['end-turn','completed',modal]]);
  await p.close();
  await p.close();
  assert.equal(m.removed(),1);
  await assert.rejects(p.call('state'),/player_unavailable/);
});

for (const fault of ['disconnect','redirect','wrong-id','wrong-session','error','malformed','timeout','abort']) {
  test('lost or invalid '+fault+' response never repeats a write or invents a receipt',async t=>{
    const controller=new AbortController();
    const m=await gateway(t,(res,id)=>{
      if (fault==='disconnect') return res.destroy();
      if (fault==='timeout') return;
      if (fault==='abort') return controller.abort();
      if (fault==='redirect') return res.writeHead(307,{location:'/mcp'}).end();
      res.writeHead(200,{'content-type':'application/json',...(fault==='wrong-session' && {'mcp-session-id':'different'})});
      if (fault==='error') return res.end(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32000,message:'sensitive'}}));
      if (fault==='malformed') return res.end(packet(id,{content:[{type:'text',text:'sensitive'}]}));
      res.end(packet(fault==='wrong-id' ? 'other' : id,tool({ok:true})));
    },{signal:controller.signal});
    const p=await openPlayer({...m.args,timeoutMs:fault==='timeout'?500:5000});
    await p.call('server_info');
    await assert.rejects(p.call('move',{unit:3}),e=>{
      assert.doesNotMatch(e.message,/sensitive/);
      assert.match(e.message,/player_/);
      return true;
    });
    await assert.rejects(p.call('move',{unit:3}),/player_unavailable/);
    assert.deepEqual(m.calls.map(c=>c.name),['server_info','move']);
    assert.deepEqual(m.audit.at(-1),['move','started',undefined]);
    await p.close();
    assert.equal(m.removed(),1);
  });
}

test('a pre-write audit failure prevents transmission while permitting lease cleanup',async t=>{
  const m=await gateway(t,(res,id)=>res.writeHead(200,{'content-type':'application/json'}).end(packet(id,tool({ok:true}))),
    {onTool:async(name,phase)=>{
      await new Promise(resolve=>setImmediate(resolve));
      if (name==='move' && phase==='started') throw Error('halt');
    }});
  const p=await openPlayer(m.args);
  await p.call('server_info');
  await assert.rejects(p.call('move',{unit:3}),/halt/);
  await assert.rejects(p.call('move',{unit:3}),/player_unavailable/);
  assert.deepEqual(await p.call('release',{lease:'lease'}),{ok:true});
  assert.deepEqual(m.calls.map(c=>c.name),['server_info','release']);
  await p.close();
});
