// Companion for muse/hook.sh: the JSON parsing and command timeout the hook
// needs, in Node.js — which the CLI already requires — so the hook does not
// depend on the external `jq` or `timeout` utilities (neither is installed
// by default on macOS or many Linux systems). Every subcommand reads JSON
// from a file or stdin and prints compact JSON (or a plain value) to stdout;
// on invalid input it prints the safe fallback instead of failing, matching
// the hook's old `jq ... || echo fallback` behaviour. Nothing here wakes
// Muse or touches the flag file; it only computes.
//
// Usage: node hook-tool.mjs <command> [args...]
//   field <file> <name>        Print a top-level field as text ("" if absent)
//   compact <file>             Print the file's JSON compacted ("{}" if unreadable)
//   encode                     JSON-encode stdin as one string
//   is-summary                 Exit 0 iff stdin is an object with a messages array
//   pending-ids                Validated pending message ids from summary stdin
//   new-chats                  Validated new chats from summary stdin
//   len                        Length of the JSON array on stdin
//   delivered-ids <file> <now> <grace>
//                              Validated delivered ids, only if the delivered
//                              marker is recent (within <grace> seconds)
//   compute <seen> <pending> <delivered> <now> <grace>
//                              {new_ids, seen} for the poll (JSON args)
//   delivered-strings <file>   String message_ids from a file, or []
//   still-pending <pending> <delivered>
//                              How many delivered ids are still pending
//   pending-count              pending_count from summary stdin, or 0
//   pluck <name>                 Print a named field from JSON stdin, compacted
//   run <seconds> <cmd...>     Run cmd with a timeout (exit 124 on timeout);
//                              stdout passes through, stderr is inherited
import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';

const MSG_ID=/^msg_[A-Za-z0-9_]+$/;
const THREAD_ID=/^thr_[A-Za-z0-9_]+$/;

async function readStdin(){
  // Collect the raw chunks and decode once: decoding each chunk
  // separately turns a multibyte character split at a stream boundary
  // into replacement characters.
  const chunks=[];
  for await (const chunk of process.stdin)chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
function parse(text,fallback){
  try{const value=JSON.parse(text);return value===undefined?fallback:value;}catch{return fallback;}
}
async function readJsonFile(path,fallback){
  try{return parse(await readFile(path,'utf8'),fallback);}catch{return fallback;}
}
function out(value){
  process.stdout.write(typeof value==='string'?value:JSON.stringify(value));
}
function isObject(value){
  return value!==null&&typeof value==='object'&&!Array.isArray(value);
}

const [command,...args]=process.argv.slice(2);

if(command==='field'){
  const [file,name]=args;
  const data=await readJsonFile(file,{});
  const value=isObject(data)?data[name]:undefined;
  out(value===undefined||value===null?'':String(value));
}else if(command==='compact'){
  const data=await readJsonFile(args[0],{});
  out(isObject(data)||Array.isArray(data)?data:{});
}else if(command==='encode'){
  // JSON-encode stdin as one string (out() writes strings raw, so stringify
  // explicitly here — the result is embedded in a log payload).
  out(JSON.stringify(await readStdin()));
}else if(command==='is-summary'){
  const data=parse(await readStdin(),null);
  process.exit(isObject(data)&&Array.isArray(data.messages)?0:1);
}else if(command==='pending-ids'){
  const data=parse(await readStdin(),null);
  const messages=isObject(data)&&Array.isArray(data.messages)?data.messages:[];
  out(messages.map(m=>isObject(m)?m.id:undefined).filter(id=>typeof id==='string'&&MSG_ID.test(id)));
}else if(command==='new-chats'){
  const data=parse(await readStdin(),null);
  const chats=isObject(data)&&Array.isArray(data.new_chats)?data.new_chats:[];
  out(chats.filter(c=>isObject(c)&&typeof c.id==='string'&&THREAD_ID.test(c.id))
    .map(c=>({id:c.id,title:c.title??null,kind:c.kind??null})));
}else if(command==='len'){
  const data=parse(await readStdin(),null);
  out(Array.isArray(data)?data.length:0);
}else if(command==='delivered-ids'){
  const [file,nowArg,graceArg]=args;
  const now=Number(nowArg),grace=Number(graceArg);
  const data=await readJsonFile(file,{});
  const epoch=isObject(data)?data.delivered_at_epoch:undefined;
  if(typeof epoch!=='number'||!Number.isFinite(epoch)||epoch>now||(now-epoch)>grace){
    out([]);
  }else{
    const ids=isObject(data)&&Array.isArray(data.message_ids)?data.message_ids:[];
    out(ids.filter(id=>typeof id==='string'&&MSG_ID.test(id)));
  }
}else if(command==='compute'){
  const [rawSeenText,pendingText,deliveredText,nowArg,graceArg]=args;
  const rawSeen=parse(rawSeenText,{});
  const pending=parse(pendingText,[]);
  const delivered=parse(deliveredText,[]);
  const now=Number(nowArg),grace=Number(graceArg);
  // Seen state: {"msg_id": first_seen_epoch}; a legacy plain id list is
  // migrated by stamping its ids at now. A non-numeric stamp is treated
  // as unseen, so a corrupt state file re-wakes once instead of failing.
  let seen={};
  if(Array.isArray(rawSeen)){
    for(const id of rawSeen)if(typeof id==='string')seen[id]=now;
  }else if(isObject(rawSeen)){
    seen={...rawSeen};
  }
  const deliveredSet=new Set(Array.isArray(delivered)?delivered:[]);
  const fresh=id=>{
    const stamp=seen[id];
    // A stamp in the future (clock rollback) is stale, not recently seen,
    // or retries are suppressed until wall time catches up — matching
    // delivered-ids, which already treats a future epoch as stale.
    return typeof stamp!=='number'||!Number.isFinite(stamp)||stamp>now||(now-stamp)>grace;
  };
  const pendingList=Array.isArray(pending)?pending.filter(id=>typeof id==='string'):[];
  const newIds=pendingList.filter(id=>!deliveredSet.has(id)&&fresh(id));
  const newSet=new Set(newIds);
  const newSeen={};
  for(const id of pendingList){
    if(newSet.has(id))newSeen[id]=now;
    else if(Object.prototype.hasOwnProperty.call(seen,id))newSeen[id]=seen[id];
  }
  out({new_ids:newIds,seen:newSeen});
}else if(command==='delivered-strings'){
  const data=await readJsonFile(args[0],{});
  const ids=isObject(data)&&Array.isArray(data.message_ids)?data.message_ids:[];
  out(ids.filter(id=>typeof id==='string'));
}else if(command==='still-pending'){
  const pending=parse(args[0],[]);
  const delivered=parse(args[1],[]);
  const pendingSet=new Set(Array.isArray(pending)?pending:[]);
  out((Array.isArray(delivered)?delivered:[]).filter(id=>pendingSet.has(id)).length);
}else if(command==='pending-count'){
  const data=parse(await readStdin(),null);
  const count=isObject(data)?data.pending_count:undefined;
  out(typeof count==='number'&&Number.isFinite(count)?count:0);
}else if(command==='pluck'){
  const data=parse(await readStdin(),null);
  const value=isObject(data)?data[args[0]]:undefined;
  out(value===undefined?null:value);
}else if(command==='run'){
  const seconds=Number(args[0]);
  const child=spawn(args[1],args.slice(2),{stdio:['ignore','pipe','inherit']});
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},(Number.isFinite(seconds)&&seconds>0?seconds:25)*1000);
  timer.unref();
  child.stdout.pipe(process.stdout);
  const code=await new Promise(resolve=>child.once('close',resolve));
  clearTimeout(timer);
  process.exit(timedOut?124:(typeof code==='number'?code:1));
}else{
  process.stderr.write('Usage: node hook-tool.mjs <field|compact|encode|is-summary|pending-ids|new-chats|len|delivered-ids|compute|delivered-strings|still-pending|pending-count|pluck|run> [...]\n');
  process.exit(2);
}
