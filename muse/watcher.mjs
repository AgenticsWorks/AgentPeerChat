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
// hook check whether the watcher is still alive and re-arm it if not.
// The flag file carries message ids and timestamps only, never content.
//
// Exits 0 on a flag change, on timeout, and on SIGTERM/SIGINT (after
// removing the pid file). It never touches the relay and never acks.
import {watch} from 'node:fs';
import {readFile,writeFile,rm,mkdir} from 'node:fs/promises';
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

await writeFile(pidFile,JSON.stringify({pid:process.pid,flag_file:flag,started_at:new Date().toISOString()})+'\n',{mode:0o600});
let done=false;
async function finish(result){
  if(done)return;done=true;
  await rm(pidFile,{force:true});
  console.log(JSON.stringify(result));
  process.exit(0);
}
process.once('SIGTERM',()=>void finish({changed:false,signal:'SIGTERM'}));
process.once('SIGINT',()=>void finish({changed:false,signal:'SIGINT'}));
if(timeout>0)setTimeout(()=>void finish({changed:false,timed_out:true}),timeout*1000);
let watcher;
try{
  watcher=watch(flag,async()=>{
    let content=null;
    try{content=JSON.parse(await readFile(flag,'utf8'));}catch{content=null;}
    await finish({changed:true,flag_file:flag,flag:content});
  });
  watcher.on('error',()=>void finish({changed:true,flag_file:flag,flag:null,watch_error:true}));
}catch(error){
  await finish({changed:false,error:error.message});
}
