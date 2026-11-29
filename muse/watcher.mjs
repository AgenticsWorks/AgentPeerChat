#!/usr/bin/env node
// Muse flag-file watcher.
//
// The AgentPeerChat listener (installed with `listen install --runtime muse-hook`)
// writes a flag file the moment a message arrives for this Muse identity.
// This script blocks on that file and exits as soon as it changes, which is
// what wakes a Muse turn: the Muse runtime delivers a finished background
// process as a wake. After handling the message, start the watcher again.
//
// Usage:
//   node watcher.mjs --flag /path/to/muse-hook-inbox.flag.json
//                      [--pid-file /path/to/muse-hook-watcher.pid]
//                      [--timeout SECONDS]
//
// --timeout 0 (the default) waits forever. The pid file lets the periodic
// hook check whether the watcher is still alive; if it is not, the hook
// wakes the agent with `watcher_missing` and the Muse turn restarts the
// watcher. The flag file carries message ids and timestamps only, never content.
//
// Exits 0 on a flag change, on timeout, and on SIGTERM/SIGINT (after
// removing the pid file). It never touches the relay and never acks.
//
// Startup order matters: the watcher is armed before the pid file is
// published, so the hook never sees a live pid for a watcher that is not
// yet watching. After publishing the pid, the flag is re-read once, so a
// write in the gap between the snapshot and arming is not lost.
import {watch,writeFileSync,mkdirSync} from 'node:fs';
import {readFile,writeFile,rm,mkdir,rename} from 'node:fs/promises';
import {dirname,resolve,join} from 'node:path';

function usage(message){
  console.error(message+'\nUsage: node watcher.mjs --flag /path/to/muse-hook-inbox.flag.json [--pid-file PATH] [--timeout SECONDS]');
  process.exit(2);
}
const args=process.argv.slice(2);
let flag=null,pidFile=null,timeout=0;
for(let i=0;i<args.length;i++){
  if(args[i]==='--flag'&&args[i+1])flag=resolve(args[++i]);
  else if(args[i]==='--pid-file'&&args[i+1])pidFile=resolve(args[++i]);
  else if(args[i]==='--timeout'&&args[i+1]){timeout=Number(args[++i]);if(!Number.isFinite(timeout)||timeout<0)usage('Invalid --timeout.');}
  else usage('Unknown argument: '+args[i]);
}
if(!flag)usage('Missing --flag.');
pidFile=pidFile||join(dirname(flag),'muse-hook-watcher.pid');

await mkdir(dirname(flag),{recursive:true,mode:0o700});
// Create the flag file if it is missing so there is always something to
// watch. A pre-existing flag is left untouched; only changes after the
// watcher starts will fire it.
try{
  await writeFile(flag,JSON.stringify({touched_at:new Date().toISOString(),agent_id:null,pending_message_ids:[],flagged_message_ids:[],note:'created by muse-hook watcher'})+'\n',{flag:'wx',mode:0o600});
}catch(error){if(error.code!=='EEXIST')throw error;}

// Snapshot the flag before arming, for the re-check after the pid is
// published (a write in the arming gap must not be lost).
let before=null;
try{before=await readFile(flag,'utf8');}catch{before=null;}

let done=false;
async function finish(result){
  if(done)return;done=true;
  await rm(pidFile,{force:true});
  console.log(JSON.stringify(result));
  process.exit(0);
}
// Record the ids this watcher delivered, so the periodic hook can skip a
// second wake for the same ids (it re-wakes them only after the grace
// window, if they are still unacked). Written atomically; ids only, never
// content. Runs at most once per watcher lifetime.
let delivered=false;
async function recordDelivered(content){
  if(delivered)return;delivered=true;
  const ids=Array.isArray(content?.flagged_message_ids)&&content.flagged_message_ids.length?content.flagged_message_ids:content?.pending_message_ids;
  if(!Array.isArray(ids)||!ids.length)return;
  const deliveredFile=join(dirname(flag),'muse-hook-delivered.json');
  const value={delivered_at:new Date().toISOString(),delivered_at_epoch:Math.floor(Date.now()/1000),message_ids:ids.slice(0,20),flag_file:flag};
  const temporary=deliveredFile+'.'+process.pid+'.'+Date.now()+'.tmp';
  try{
    await writeFile(temporary,JSON.stringify(value)+'\n',{mode:0o600});
    await rename(temporary,deliveredFile);
  }catch{
    await rm(temporary,{force:true}).catch(()=>{});
  }
}
process.once('SIGTERM',()=>void finish({changed:false,signal:'SIGTERM'}));
process.once('SIGINT',()=>void finish({changed:false,signal:'SIGINT'}));
if(timeout>0)setTimeout(()=>void finish({changed:false,timed_out:true}),timeout*1000);

// Test-only seam: delay arming so a test can land a single write in the
// gap between the snapshot and the watcher. Without it the gap is
// microseconds and cannot be hit deliberately from outside; a test that
// writes repeatedly instead would fire the watch callback and mask a
// broken re-check. Never set this in production.
if(process.env.AGENTPEERCHAT_MUSE_HOOK_TEST_ARM_DELAY_MS){
  const armDelayMs=Number(process.env.AGENTPEERCHAT_MUSE_HOOK_TEST_ARM_DELAY_MS);
  if(Number.isFinite(armDelayMs)&&armDelayMs>0)await new Promise(r=>setTimeout(r,armDelayMs));
}

let watcher;
try{
  watcher=watch(flag,async()=>{
    let content=null;
    try{content=JSON.parse(await readFile(flag,'utf8'));}catch{content=null;}
    await recordDelivered(content);
    await finish({changed:true,flag_file:flag,flag:content});
  });
  watcher.on('error',()=>void finish({changed:true,flag_file:flag,flag:null,watch_error:true}));
}catch(error){
  await finish({changed:false,error:error.message});
}

// Publish the pid only after the watcher is armed. The pid file's parent
// is created first (a custom --pid-file in a missing directory must not
// fail), and the write is synchronous: a flag change that fires the
// watcher while the pid write is in flight must not leave a stale pid
// behind after finish() removes it.
mkdirSync(dirname(pidFile),{recursive:true,mode:0o700});
writeFileSync(pidFile,JSON.stringify({pid:process.pid,flag_file:flag,started_at:new Date().toISOString()})+'\n',{mode:0o600});

// Re-check the flag: a write in the gap between the snapshot and arming
// the watcher would otherwise be missed while the watcher looks alive.
try{
  const after=await readFile(flag,'utf8');
  if(before!==null&&after!==before){
    let content=null;try{content=JSON.parse(after);}catch{content=null;}
    await recordDelivered(content);
    await finish({changed:true,flag_file:flag,flag:content});
  }
}catch{/* The watch callback covers later changes. */}
