// The trusted executor owns one Streamable HTTP session per player grant.
// Wire credentials stay in this closure. A dropped POST must never be replayed.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { validTurnControls } from './turn-controls.mjs';
import { validReports } from './reports.mjs';
import { isSwitch } from './switch-receipts.mjs';
import { windowBinding } from './lifecycle-evidence.mjs';

const routes = JSON.parse(readFileSync(new URL('./civ2lib/action_paths.json', import.meta.url),'utf8'));
const protocolVersion = '2025-06-18';
const allowed = new Set(['server_info','read_game','list_games','game_status','list_saves',
  'claim','release','start_game','resume_game','recover_game','close_game',
  'status','state','dialog','confirm_turn','settle_checkpoint','activate','move','goto','order','found-city',
  'produce','close-city','respond','rates','labor','revolt','end-turn']);

export function gatewayOrigin(url) {
  let endpoint;
  try { endpoint = new URL(url); } catch { throw Error('invalid gateway origin'); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash)
    throw Error('invalid gateway origin');
  return endpoint.origin;
}

function check(ok, code='invalid_player_response') {
  if (!ok) throw Object.assign(Error(code), {lifecycle:code});
}

function parse(text) {
  // A malformed response may contain credentials. Do not expose JSON.parse diagnostics.
  try { return JSON.parse(text); } catch { check(false); }
}

function rpcResult(msg, id) {
  check(msg?.jsonrpc==='2.0' && msg.id===id && msg.result && !('error' in msg));
  return msg.result;
}

async function readResult(res, id) {
  const type = res.headers['content-type']?.split(';')[0].trim().toLowerCase();
  check(type==='application/json' || type==='text/event-stream');
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let text = '', size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    check(size <= 24*1024*1024);
    text += decoder.decode(chunk,{stream:true});
    if (type==='application/json') continue;
    // The SDK can send progress notifications before the correlated result.
    let end;
    while ((end=/\r?\n\r?\n/.exec(text))) {
      const data = text.slice(0,end.index).split(/\r?\n/)
        .filter(line=>line.startsWith('data:')).map(line=>line.slice(5)).join('\n');
      text = text.slice(end.index+end[0].length);
      if (!data.trim()) continue;
      const msg = parse(data);
      if (msg?.jsonrpc==='2.0' && !('id' in msg) && msg.method?.startsWith('notifications/')) continue;
      return rpcResult(msg,id);
    }
  }
  check(type==='application/json');
  return rpcResult(parse(text+decoder.decode()),id);
}

function unwrap(result) {
  const [item] = result.content ?? [];
  check(result.content?.length===1 && item?.type==='text' && typeof item.text==='string');
  const value = parse(item.text);
  // An in-band failure (e.g. modal_open) can still carry a dispatched result.
  check(typeof value?.ok==='boolean' && (result.isError ?? false)===!value.ok);
  return value;
}

export async function openPlayer({url,token,signal,onSession,onTool,switches,timeoutMs=630_000}) {
  const endpoint = new URL('/mcp',gatewayOrigin(url));
  const request = endpoint.protocol==='https:' ? https : http;
  check(typeof token==='string' && /^[\x21-\x7e]+$/.test(token) &&
    typeof onSession==='function' && typeof onTool==='function' &&
    Number.isSafeInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=2147483647, 'invalid_player_options');

  let session, verified=false, closed=false, busy=false, failed=false;
  async function wire(method, message) {
    const headers = {authorization:'Bearer '+token, accept:'application/json, text/event-stream'};
    if (session) {
      headers['mcp-session-id'] = session;
      headers['mcp-protocol-version'] = protocolVersion;
    }
    const body = message && JSON.stringify(message);
    if (body) headers['content-type'] = 'application/json';
    const cleanup = method==='DELETE';
    const cancel = new AbortController();
    const stop = ()=>cancel.abort();
    const ms = message?.method==='tools/call' ? timeoutMs : Math.min(timeoutMs,cleanup?5_000:15_000);
    const timer = setTimeout(stop,ms);
    if (!cleanup) signal?.addEventListener('abort',stop,{once:true});
    let res;
    try {
      if (!cleanup) check(!signal?.aborted && !closed,'player_aborted');
      // Use the bare HTTP API: no redirects, retries, cookies or ambient auth.
      res = await new Promise((resolve,reject)=>{
        request(endpoint,{method,headers,signal:cancel.signal},resolve).on('error',reject).end(body);
      });
      if (cleanup) return;
      if (method==='HEAD') {
        check(res.statusCode===204 && res.headers['x-civ2-access']==='player','wrong_player_role');
        return;
      }
      const sid = res.headers['mcp-session-id'];
      check(!session || sid===undefined || sid===session,'player_session_changed');
      if (!message.id) {
        check(res.statusCode===202);
        return;
      }
      check(res.statusCode===200,'player_http_error');
      if (message.method==='initialize') {
        check(typeof sid==='string' && /^[\x21-\x7e]{1,256}$/.test(sid),'missing_player_session');
        session = sid;
      }
      return await readResult(res,message.id);
    } catch (e) {
      if (e.lifecycle) throw e;
      // A malformed body is a protocol violation, not a lost response.
      if (e.code==='ERR_ENCODING_INVALID_ENCODED_DATA') check(false);
      check(false,signal?.aborted?'player_aborted':cancel.signal.aborted?'player_timeout':'player_transport');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort',stop);
      res?.destroy();
    }
  }

  const rpc = (method,params)=>wire('POST',{jsonrpc:'2.0',id:randomUUID(),method,params});
  async function close() {
    if (closed) return;
    closed = true;
    // DELETE releases the HTTP session only. A verified lease release and
    // explicit revocation are separate steps even when DELETE succeeds.
    if (session) await wire('DELETE').catch(()=>{});
  }
  try {
    await wire('HEAD');
    const init = await rpc('initialize',{protocolVersion,capabilities:{},clientInfo:{name:'civ2-player',version:'2'}});
    check(init.protocolVersion===protocolVersion,'wrong_player_protocol');
    await wire('POST',{jsonrpc:'2.0',method:'notifications/initialized',params:{}});
    await onSession(session);
  } catch (e) {
    await close();
    throw e;
  }

  async function call(name,args={}) {
    check(!closed && !busy && (!failed || name==='release') && !signal?.aborted,'player_unavailable');
    check(allowed.has(name) && (verified || name==='server_info'),'player_tool_denied');
    busy = true;
    try {
      const parameters = structuredClone(args);
      let journal;
      if (isSwitch(name)) {
        check(switches,'missing_switch_journal');
        journal = switches.prepare(name,parameters,session);
      }
      const settling=name==='settle_checkpoint';
      const confirming=name==='confirm_turn';
      if (settling || confirming) check(typeof parameters.request_id==='string' && /^[a-f0-9-]{36}$/.test(parameters.request_id));
      await onTool(name,'started',journal?.started ?? windowBinding(name,parameters));
      journal?.validate();
      let data, recovered=false;
      try {
        data = unwrap(await rpc('tools/call',{name,arguments:parameters}));
      } catch (error) {
        // The only permitted fallback is a read using the *same* durable ID.
        // A different session, bad envelope, or abort must still fence the caller.
        if (!journal || closed || signal?.aborted ||
            !['player_transport','player_timeout'].includes(error.lifecycle)) throw error;
        data = await journal.lookup(error.lifecycle);
        recovered=true;
        check(!signal?.aborted && !closed,'player_aborted');
      }
      if (journal) {
        check(data.request_id===journal.started.request_id,'switch_request_mismatch');
        if (!recovered) {
          check(!['receipt_source','lookup_sha256','transport_error'].some(k=>Object.hasOwn(data,k)));
          data = {...data,receipt_source:'wire'};
        }
      }
      if (confirming && data.ok) check(data.id===parameters.id && data.instance_id===parameters.instance_id &&
        data.request_id===parameters.request_id && data.origin_request_id===parameters.origin_request_id &&
        data.turn===parameters.turn && data.verified===true && data.dispatched===false && !data.recovery_required &&
        !data.checkpoint && !data.latest_save && !data.effect && !data.turn_advanced, 'unverified_turn');
      if (settling && data.ok) check(data.id===parameters.id && data.instance_id===parameters.instance_id &&
        data.turn===parameters.turn && data.request_id===parameters.request_id && data.verified===true &&
        data.latest_save==='T'+String(parameters.turn).padStart(4,'0')+'.SAV' && !data.recovery_required &&
        !Object.hasOwn(data,'record_seq'), 'unverified_checkpoint');
      // No new player action may use a different handler after delivery.
      // A pre-dispatch refusal (e.g. a stale dialog) has no entry to attest.
      if (Object.hasOwn(data,'action_path')) {
        check(Object.hasOwn(routes,name) && routes[name].includes(data.action_path),'wrong_action_path');
      } else if (Object.hasOwn(routes,name)) {
        check(!data.ok && data.dispatched!==true && !data.labor_attempt && !data.action_applied,'missing_action_path');
      }
      if (data.ok && name==='state') {
        if ('turn_controls' in data) check(validTurnControls(data),'invalid_turn_controls');
        // Match the CLI field selector. An empty selection requests the full board.
        const fields=typeof parameters.only==='string'
          ? parameters.only.split(',').map(s=>s.trim()).filter(Boolean) : [];
        if ('reports' in data || (data.in_game && (!fields.length || fields.includes('reports'))))
          check(validReports(data),'invalid_reports');
      }
      // Recovery identifies the live game with a partial board. The lifecycle
      // still requires a separate full state before the player can act.
      if (data.ok && name==='recover_game' && data.state && Object.hasOwn(data.state,'reports'))
        check(validReports(data.state),'invalid_reports');
      await onTool(name,'completed',data);
      if (name==='server_info') {
        check(data.ok && data.access==='player' && data.protocol===6 && data.player_view===1 &&
          data.execution_records===2 && data.lifecycle_receipts===1 && data.game_reports===2 && data.lease_timing===1 && data.turn_progress===1 && data.action_paths===1 &&
          (!('turn_controls' in data) || data.turn_controls===1) && !('turn_records' in data) &&
          Array.isArray(data.tools) && data.tools.includes('settle_checkpoint') && data.tools.includes('confirm_turn') &&
          ['managed','generic'].includes(data.record_mode),'wrong_player_role');
        verified = true;
      }
      return data;
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      busy = false;
    }
  }
  return Object.freeze({call,close});
}
