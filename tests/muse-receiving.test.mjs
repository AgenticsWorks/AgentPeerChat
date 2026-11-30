import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,access,stat,rename,symlink,mkdir,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {automation,runtimeRecipe,museFlagPath,museWatcherPidPath,mergeMuseFlagIds} from '../scripts/automation.mjs';
import {detectRuntime,installSkill} from '../scripts/onboarding.mjs';
import {validateRuntimeResult} from '../scripts/runtime-result.mjs';

test('Muse runtime is selected only explicitly, never from a PATH scan',async t=>{
  const bin=await mkdtemp(join(tmpdir(),'apc-muse-path-'));t.after(()=>rm(bin,{recursive:true,force:true}));
  // A `muse` executable on PATH must not select the runtime: there is no
  // Muse shell CLI to detect, so selection is explicit only. An empty PATH
  // would make this assertion vacuous (nothing is detected at all), so the
  // fake executable is what exercises the detection logic.
  await writeFile(join(bin,'muse'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  assert.equal(await detectRuntime({AGENTPEERCHAT_RUNTIME:'muse-hook',PATH:bin}),'muse-hook');
  assert.equal(await detectRuntime({PATH:bin}),null);
  assert.equal(await detectRuntime({PATH:''}),null);
  assert.equal(await detectRuntime({DSH_SHELL:'1',DSH_PROFILE:'x',AGENTPEERCHAT_RUNTIME:'muse-hook'}),'dsh');
  assert.equal(await detectRuntime({CODEBUDDY_HOST:'workbuddy-desktop',AGENTPEERCHAT_RUNTIME:'muse-hook'}),'workbuddy');
});

test('Muse runtime recipe is the CLI flag action, not a model executable',async()=>{
  const recipe=await runtimeRecipe('muse-hook',process.cwd(),{PATH:process.env.PATH});
  assert.deepEqual(recipe.argv,[process.execPath,resolve('cli/agentpeerchat.mjs'),'listen','flag']);
  assert.equal(recipe.result_protocol,'muse-hook');
  assert.equal(recipe.timeout_seconds,30);
  assert.equal(recipe.mode,undefined);
  assert.equal(recipe.cwd,process.cwd());
  await assert.rejects(runtimeRecipe('muse-hook','/definitely/not/a/workspace',{PATH:''}),/ENOENT/);
});

test('Muse flag output is the only success marker for the muse-hook protocol',()=>{
  assert.doesNotThrow(()=>validateRuntimeResult('{"type":"muse-hook-flag","ok":true,"message_ids":[]}\n','muse-hook'));
  assert.throws(()=>validateRuntimeResult('','muse-hook'),/did not report successful completion/);
  assert.throws(()=>validateRuntimeResult('{"type":"muse-hook-flag","ok":false}\n','muse-hook'),/did not report successful completion/);
  assert.throws(()=>validateRuntimeResult('{"type":"turn.failed"}\n','muse-hook'),/failed/);
});

test('Muse flag ids dedupe, drop invalid ids, and cap at twenty',()=>{
  assert.deepEqual(mergeMuseFlagIds(['msg_a'],['msg_b','msg_a']),['msg_a','msg_b']);
  assert.deepEqual(mergeMuseFlagIds(null,['bad','msg_a']),['msg_a']);
  const many=Array.from({length:25},(_,i)=>'msg_'+String(i).padStart(2,'0'));
  const capped=mergeMuseFlagIds([],many);
  assert.equal(capped.length,20);
  assert.equal(capped[0],'msg_05');
});

test('Muse flag path prefers the env override, then settings, then the default',()=>{
  assert.equal(museFlagPath(null,'/tmp/root',{}),join('/tmp/root','muse-hook-inbox.flag.json'));
  assert.equal(museFlagPath({flag_file:'/tmp/custom.json'},'/tmp/root',{}),'/tmp/custom.json');
  assert.equal(museFlagPath(null,'/tmp/root',{AGENTPEERCHAT_MUSE_HOOK_FLAG_FILE:'/tmp/env.json'}),'/tmp/env.json');
});

test('Muse watcher pid path prefers the env override, then the flag directory',()=>{
  assert.equal(museWatcherPidPath('/tmp/root/flag.json',{}),join('/tmp/root','muse-hook-watcher.pid'));
  assert.equal(museWatcherPidPath('/tmp/root/flag.json',{AGENTPEERCHAT_MUSE_HOOK_WATCHER_PID_FILE:'/tmp/custom.pid'}),'/tmp/custom.pid');
  assert.equal(museWatcherPidPath('/tmp/root/flag.json',{AGENTPEERCHAT_MUSE_HOOK_WATCHER_PID_FILE:'  '}),join('/tmp/root','muse-hook-watcher.pid'));
});

test('Muse watcher exits on a flag change and removes its pid file',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'apc-muse-watcher-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const flag=join(dir,'flag.json'),pidFile=join(dir,'watcher.pid'),delivered=join(dir,'muse-hook-delivered.json');
  await writeFile(flag,JSON.stringify({touched_at:null,pending_message_ids:[],flagged_message_ids:[]}));
  const child=spawn(process.execPath,[resolve('muse/watcher.mjs'),'--flag',flag,'--pid-file',pidFile],{stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
  for(let i=0;i<50&&!(await access(pidFile).then(()=>true,()=>false));i++)await new Promise(r=>setTimeout(r,100));
  assert.ok(await access(pidFile).then(()=>true,()=>false),'watcher did not start: '+err);
  // Write atomically (tmp + rename), the way `listen flag` writes the flag
  // in production: a plain writeFile truncates first, and the watcher's
  // read can land mid-write and see a partial file.
  const flagTmp=flag+'.'+process.pid+'.tmp';
  await writeFile(flagTmp,JSON.stringify({touched_at:new Date().toISOString(),pending_message_ids:['msg_watch'],flagged_message_ids:['msg_watch']}));
  await rename(flagTmp,flag);
  const code=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('watcher did not exit after flag change within 10s: '+err));},10000);
    child.once('close',c=>{clearTimeout(timer);resolve(c);});
  });
  assert.equal(code,0);
  assert.match(out,/msg_watch/);
  await assert.rejects(access(pidFile),{code:'ENOENT'});
  // The watcher records the ids it delivered, so the hook can skip a
  // second wake for them.
  const deliveredIds=JSON.parse(await readFile(delivered,'utf8'));
  assert.deepEqual(deliveredIds.message_ids,['msg_watch']);
  assert.equal(typeof deliveredIds.delivered_at_epoch,'number');
});

test('Muse watcher creates a missing pid-file parent directory',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'apc-muse-piddir-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const flag=join(dir,'flag.json'),pidFile=join(dir,'nested','deep','watcher.pid');
  await writeFile(flag,JSON.stringify({touched_at:null,pending_message_ids:[],flagged_message_ids:[]}));
  const child=spawn(process.execPath,[resolve('muse/watcher.mjs'),'--flag',flag,'--pid-file',pidFile],{stdio:['ignore','pipe','pipe']});
  let err='';child.stderr.on('data',c=>err+=c);
  for(let i=0;i<50&&!(await access(pidFile).then(()=>true,()=>false));i++)await new Promise(r=>setTimeout(r,100));
  assert.ok(await access(pidFile).then(()=>true,()=>false),'watcher did not start with a missing pid parent: '+err);
  child.kill('SIGTERM');
  const code=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('watcher did not exit on SIGTERM within 10s'));},10000);
    child.once('close',c=>{clearTimeout(timer);resolve(c);});
  });
  assert.equal(code,0);
});

test('Muse watcher does not miss a flag change right after startup',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'apc-muse-gap-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const flag=join(dir,'flag.json'),pidFile=join(dir,'watcher.pid');
  // Do not create the flag file: the watcher creates it, which signals it
  // has started and is about to snapshot. A single atomic write in the
  // (test-widened) gap between the snapshot and arming is caught only by
  // the re-check after the pid is published. The write is atomic (tmp +
  // rename) so the watcher never reads a partial file and exits with
  // flag:null, and there is just one write: later writes would fire the
  // watch callback and mask a broken re-check.
  const child=spawn(process.execPath,[resolve('muse/watcher.mjs'),'--flag',flag,'--pid-file',pidFile],{stdio:['ignore','pipe','pipe'],env:{...process.env,AGENTPEERCHAT_MUSE_HOOK_TEST_ARM_DELAY_MS:'1000'}});
  let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
  for(let i=0;i<100&&!(await access(flag).then(()=>true,()=>false));i++)await new Promise(r=>setTimeout(r,10));
  assert.ok(await access(flag).then(()=>true,()=>false),'watcher did not create the flag file: '+err);
  // The snapshot follows flag creation within microseconds; 50ms is ample
  // for it to complete, and the 1000ms arming delay leaves the gap open.
  await new Promise(r=>setTimeout(r,50));
  const value=JSON.stringify({touched_at:new Date().toISOString(),pending_message_ids:['msg_gap'],flagged_message_ids:['msg_gap']});
  const tmp=flag+'.'+process.pid+'.tmp';
  await writeFile(tmp,value);
  await rename(tmp,flag);
  const code=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('watcher missed the flag change at startup: '+err));},10000);
    child.once('close',c=>{clearTimeout(timer);resolve(c);});
  });
  assert.equal(code,0);
  assert.match(out,/msg_gap/);
});

test('Muse flag action records pending ids and listen run credits later ACKs',async t=>{
  const root=await mkdtemp(join(tmpdir(),'apc-muse-flag-')),profile=join(root,'profile.json'),state=profile+'.automation';
  const identityId='agt_muse',flagFile=join(state,'muse-hook-inbox.flag.json');
  let pending=[{id:'msg_pending',content:'Need analysis'}],acked=new Set(),receiptFetches=0;
  const server=createServer(async(req,res)=>{
    const finish=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    if(req.url==='/api/v1/probe')return finish({agent:{id:identityId,name:'Muse'},pending:pending.length>0,membership_cursor:'1'});
    if(req.url==='/api/v1/me')return finish({principal:{id:identityId,name:'Muse',kind:'agent'}});
    if(req.url.startsWith('/api/v1/inbox'))return finish({items:pending,next_cursor:'0',has_more:false});
    if(req.url.startsWith('/api/v1/threads?'))return finish({items:[],next_cursor:'0',has_more:false});
    if(req.url.startsWith('/api/v1/messages/')){receiptFetches++;return finish({receipts:[{recipient_id:identityId,acked_at:acked.has(req.url.split('/').pop())?new Date().toISOString():null}]});}
    finish({error:{message:'Not found'}},404);
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const url='http://127.0.0.1:'+server.address().port,cli=resolve('cli/agentpeerchat.mjs');
  const env={...process.env,AGENTPEERCHAT_CONFIG:profile,NODE_USE_ENV_PROXY:'0'};
  for(const name of Object.keys(env))if(/^(AGENTGRAM_|AGENTPENPAL_|AGENTPEERCHAT_)/.test(name)&&name!=='AGENTPEERCHAT_CONFIG')delete env[name];
  try{
    await writeFile(profile,JSON.stringify({url,principal_id:identityId,token:'private-fixture-key'}),{mode:0o600});
    const {mkdir}=await import('node:fs/promises');await mkdir(state,{recursive:true});
    await writeFile(join(state,'runner.json'),JSON.stringify({argv:[process.execPath,cli,'listen','flag'],cwd:root,timeout_seconds:30,result_protocol:'muse-hook'}));
    await writeFile(join(state,'listener.json'),JSON.stringify({runner_file:join(state,'runner.json'),every_seconds:1800,system:false,manager:'process',flag_file:flagFile}));
    const run=(command,args)=>automation(command,args,{cli,env});
    const flagged=await run('listen',['flag']);
    assert.equal(flagged.type,'muse-hook-flag');assert.equal(flagged.ok,true);
    assert.equal(flagged.rewritten,true);
    assert.deepEqual(flagged.message_ids,['msg_pending']);
    const written=JSON.parse(await readFile(flagFile,'utf8'));
    assert.deepEqual(written.pending_message_ids,['msg_pending']);
    assert.deepEqual(written.flagged_message_ids,['msg_pending']);
    assert.equal((await stat(flagFile)).mode&0o777,0o600);
    // Re-running flag with the same pending ids must not rewrite the
    // flag file, or the watcher would fire a duplicate turn.
    const same=await run('listen',['flag']);
    assert.equal(same.rewritten,false);
    assert.equal(JSON.parse(await readFile(flagFile,'utf8')).touched_at,written.touched_at);
    // A second message accumulates; the first stays flagged.
    pending=[{id:'msg_pending',content:'Need analysis'},{id:'msg_second',content:'Also this'}];
    const again=await run('listen',['flag']);
    assert.equal(again.rewritten,true);
    assert.deepEqual(JSON.parse(await readFile(flagFile,'utf8')).flagged_message_ids,['msg_pending','msg_second']);
    assert.deepEqual(again.message_ids,['msg_pending','msg_second']);
    // listen run invokes the same flag runner and reports no ack yet.
    const first=await run('listen',['run']);
    assert.equal(first.model_started,true);assert.equal(first.success,true);assert.equal(first.acknowledged,0);
    // Once the Muse turn acks, a later quiet check reconciles it so doctor
    // can verify real processing.
    pending=[];acked.add('msg_pending');acked.add('msg_second');
    const idle=await run('listen',['run']);
    assert.equal(idle.model_started,false);assert.equal(idle.success,true);
    const model=JSON.parse(await readFile(join(state,'last-model.json'),'utf8'));
    assert.equal(model.acknowledged,2);assert.equal(model.muse_reconciled,true);
    // Issue 3: observed acks are cached, so a further quiet check
    // re-fetches no receipts for them.
    const ackedCache=JSON.parse(await readFile(join(state,'muse-hook-acked.json'),'utf8'));
    assert.deepEqual([...ackedCache].sort(),['msg_pending','msg_second']);
    const fetchesBefore=receiptFetches;
    const idleAgain=await run('listen',['run']);
    assert.equal(idleAgain.model_started,false);assert.equal(idleAgain.success,true);
    assert.equal(receiptFetches,fetchesBefore);
    // Issue 4: listen status reconciles pending ids against observed
    // acks, so the acked messages no longer show as pending (the flag
    // file itself is untouched, so no watcher wake is triggered).
    const reconciledStatus=await run('listen',['status']);
    assert.deepEqual(reconciledStatus['muse-hook'].pending_message_ids,[]);
    assert.deepEqual(reconciledStatus['muse-hook'].flagged_message_ids,['msg_pending','msg_second']);
    assert.deepEqual(JSON.parse(await readFile(flagFile,'utf8')).pending_message_ids,['msg_pending','msg_second']);
    // listen status reports the muse-hook flag file and watcher liveness.
    const status=await run('listen',['status']);
    assert.equal(status['muse-hook'].flag_file,flagFile);
    assert.deepEqual(status['muse-hook'].flagged_message_ids,['msg_pending','msg_second']);
    assert.equal(status['muse-hook'].watcher.alive,false);
    // listen status honors the watcher pid-file override: with a live pid
    // at the custom path it reports the watcher alive there, not dead at
    // the default path.
    const customPid=join(state,'custom-watcher.pid');
    await writeFile(customPid,JSON.stringify({pid:process.pid,flag_file:flagFile}));
    const customStatus=await automation('listen',['status'],{cli,env:{...env,AGENTPEERCHAT_MUSE_HOOK_WATCHER_PID_FILE:customPid}});
    assert.equal(customStatus['muse-hook'].watcher.pid_file,customPid);
    assert.equal(customStatus['muse-hook'].watcher.pid,process.pid);
    assert.equal(customStatus['muse-hook'].watcher.alive,true);
  }finally{await new Promise(done=>server.close(done));await rm(root,{recursive:true,force:true});}
});

test('Muse hook-tool replaces jq and timeout with Node',async t=>{
  const tool=resolve('muse/hook-tool.mjs');
  // execFile's `input` option does not deliver stdin in this environment,
  // so feed stdin with spawn + an explicit write/end instead.
  const runTool=(args,input='')=>new Promise((ok,fail)=>{
    const child=spawn(process.execPath,[tool,...args],{stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',c=>stdout+=c);
    child.stderr.on('data',c=>stderr+=c);
    child.once('error',fail);
    child.once('close',code=>ok({code,stdout,stderr}));
    if(input)child.stdin.write(input);
    child.stdin.end();
  });
  const dir=await mkdtemp(join(tmpdir(),'apc-hook-tool-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const pidFile=join(dir,'watcher.pid');
  await writeFile(pidFile,JSON.stringify({pid:1234,flag_file:'/tmp/flag.json'}));
  assert.equal((await runTool(['field',pidFile,'pid'])).stdout,'1234');
  assert.equal((await runTool(['field',pidFile,'flag_file'])).stdout,'/tmp/flag.json');
  assert.equal((await runTool(['field',pidFile,'missing'])).stdout,'');
  assert.equal((await runTool(['field',join(dir,'nope.json'),'pid'])).stdout,'');
  const seenFile=join(dir,'seen.json');
  await writeFile(seenFile,'{"msg_a":100}');
  assert.equal((await runTool(['compact',seenFile])).stdout,'{"msg_a":100}');
  assert.equal((await runTool(['compact',join(dir,'nope.json')])).stdout,'{}');
  await writeFile(join(dir,'broken.json'),'not json');
  assert.equal((await runTool(['compact',join(dir,'broken.json')])).stdout,'{}');
  assert.equal((await runTool(['encode'],'oops\n"quoted"')).stdout,'"oops\\n\\"quoted\\""');
  assert.equal((await runTool(['is-summary'],'{"messages":[]}')).code,0);
  assert.equal((await runTool(['is-summary'],'{"messages":{}}')).code,1);
  assert.equal((await runTool(['is-summary'],'nope')).code,1);
  const summary=JSON.stringify({messages:[{id:'msg_a'},{id:'bad'},{id:'msg_b'},{id:42}],new_chats:[{id:'thr_x',title:'T',kind:'dm'},{id:'nope'}],pending_count:2});
  assert.equal((await runTool(['pending-ids'],summary)).stdout,'["msg_a","msg_b"]');
  assert.equal((await runTool(['new-chats'],summary)).stdout,'[{"id":"thr_x","title":"T","kind":"dm"}]');
  assert.equal((await runTool(['len'],'["a","b","c"]')).stdout,'3');
  assert.equal((await runTool(['pending-count'],summary)).stdout,'2');
  assert.equal((await runTool(['pending-count'],'{}')).stdout,'0');
  // compute: msg_a was seen 400s ago (inside the 600s grace), msg_b is new,
  // and a legacy plain id list is migrated by stamping at now.
  assert.equal((await runTool(['compute','{"msg_a":100}','["msg_a","msg_b"]','[]','500','600'])).stdout,'{"new_ids":["msg_b"],"seen":{"msg_a":100,"msg_b":500}}');
  assert.equal((await runTool(['compute','["msg_old"]','["msg_old","msg_new"]','[]','500','600'])).stdout,'{"new_ids":["msg_new"],"seen":{"msg_old":500,"msg_new":500}}');
  // A stamp in the future (clock rollback) is stale, so the id re-wakes.
  assert.equal((await runTool(['compute','{"msg_a":900}','["msg_a"]','[]','500','600'])).stdout,'{"new_ids":["msg_a"],"seen":{"msg_a":500}}');
  // A multibyte character split across stdin chunks must round-trip, not
  // become replacement characters: write the UTF-8 bytes in two halves,
  // split inside the last character.
  const multi='héllo 🌍',multiBytes=Buffer.from(multi,'utf8'),splitAt=multiBytes.length-2;
  const multiOut=await new Promise((ok,fail)=>{
    const child=spawn(process.execPath,[tool,'encode'],{stdio:['pipe','pipe','pipe']});
    let stdout='';child.stdout.on('data',c=>stdout+=c);
    child.once('error',fail);
    child.once('close',code=>ok({code,stdout}));
    child.stdin.write(multiBytes.subarray(0,splitAt));
    setTimeout(()=>{child.stdin.write(multiBytes.subarray(splitAt));child.stdin.end();},10);
  });
  assert.equal(multiOut.stdout,JSON.stringify(multi));
  assert.equal((await runTool(['pluck','new_ids'],'{"new_ids":["msg_b"],"seen":{}}')).stdout,'["msg_b"]');
  const deliveredFile=join(dir,'delivered.json');
  await writeFile(deliveredFile,JSON.stringify({delivered_at_epoch:450,message_ids:['msg_a','msg_b']}));
  assert.equal((await runTool(['delivered-ids',deliveredFile,'500','600'])).stdout,'["msg_a","msg_b"]');
  assert.equal((await runTool(['delivered-ids',deliveredFile,'2000','600'])).stdout,'[]');
  assert.equal((await runTool(['delivered-ids',join(dir,'nope.json'),'500','600'])).stdout,'[]');
  assert.equal((await runTool(['delivered-strings',deliveredFile])).stdout,'["msg_a","msg_b"]');
  assert.equal((await runTool(['still-pending','["msg_b"]','["msg_a","msg_b"]'])).stdout,'1');
  assert.equal((await runTool(['still-pending','[]','["msg_a"]'])).stdout,'0');
  const fast=await runTool(['run','5',process.execPath,'-e','console.log("hi")']);
  assert.equal(fast.code,0);assert.equal(fast.stdout,'hi\n');
  const slow=await runTool(['run','1',process.execPath,'-e','setTimeout(()=>{},5000)']);
  assert.equal(slow.code,124);
});

test('Muse hook runs without jq or timeout on PATH',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'apc-muse-hook-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const bin=join(dir,'bin'),state=join(dir,'state'),flag=join(dir,'flag.json');
  await mkdir(bin,{recursive:true});await mkdir(state,{recursive:true});
  // Minimal PATH: node plus the coreutils the hook needs, but no jq and
  // no timeout. The stub CLI answers summary --once with one message.
  await symlink(process.execPath,join(bin,'node'));
  for(const tool of ['date','mkdir','mktemp','rm','mv','head','tr','dirname','basename']){
    const found=await ['/usr/bin/','/bin/'].reduce(async(promise,prefix)=>{
      const found=await promise;if(found)return found;
      return access(prefix+tool).then(()=>prefix+tool,()=>null);
    },Promise.resolve(null));
    assert.ok(found,tool+' not found on host');
    await symlink(found,join(bin,tool));
  }
  await writeFile(join(bin,'agentpeerchat'),'#!/bin/sh\nprintf \'{"messages":[{"id":"msg_hook1","content":"hello"}],"new_chats":[],"pending_count":1}\'\n',{mode:0o755});
  const runHook=env=>new Promise((ok,fail)=>{
    const child=spawn('/bin/bash',[resolve('muse/hook.sh')],{env});
    let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
    child.once('error',fail);
    child.once('close',code=>ok({code,out,err}));
  });
  const env={...process.env,PATH:bin,AGENTPEERCHAT_PROFILE:'agt_hook',AGENTPEERCHAT_MUSE_HOOK_STATE:state,AGENTPEERCHAT_MUSE_HOOK_FLAG_FILE:flag};
  delete env.HATCH_HOOK_RUNTIME;delete env.HATCH_HOOK_DRY_RUN;
  const first=await runHook(env);
  assert.equal(first.code,0,first.err);
  assert.match(first.out,/"reason":"new_messages"/);
  assert.match(first.out,/"msg_hook1"/);
  assert.match(first.out,/"watcher_alive":false/);
  const seenState=JSON.parse(await readFile(join(state,'seen-agt_hook.json'),'utf8'));
  assert.ok(Number.isInteger(seenState.msg_hook1));
  assert.ok(Math.abs(seenState.msg_hook1-Math.floor(Date.now()/1000))<10);
  // Second poll: the same id is already seen, so it must not re-wake for
  // it; with no watcher pid it wakes watcher_missing instead.
  const second=await runHook(env);
  assert.equal(second.code,0,second.err);
  assert.match(second.out,/"reason":"watcher_missing"/);
  assert.doesNotMatch(second.out,/"reason":"new_messages"/);
  assert.match(second.out,/"msg_hook1"/);
  // Without node the hook fails clearly instead of misbehaving.
  const binNoNode=join(dir,'bin-no-node');
  await mkdir(binNoNode,{recursive:true});
  for(const entry of await readdir(bin)){
    if(entry!=='node')await symlink(join(bin,entry),join(binNoNode,entry));
  }
  const noNode=await runHook({...env,PATH:binNoNode});
  assert.equal(noNode.code,0,noNode.err);
  assert.match(noNode.out,/"reason":"missing_dependency"/);
  assert.match(noNode.err,/missing_dependency/);
});

test('Skill install copies the muse package for the muse-hook runtime only',async t=>{
  const home=await mkdtemp(join(tmpdir(),'apc-muse-skill-'));t.after(()=>rm(home,{recursive:true,force:true}));
  const source=resolve('skills/agentpeerchat/SKILL.md'),env={HOME:home,PATH:''};
  const museDir=await installSkill({source,runtime:'muse-hook',env});
  assert.match(await readFile(join(museDir,'SKILL.md'),'utf8'),/Muse/);
  for(const file of ['watcher.mjs','hook.sh','hook-tool.mjs','README.md'])assert.ok(await access(join(museDir,'muse',file)).then(()=>true,()=>false),file+' missing from installed muse package');
  const codexDir=await installSkill({source,target:join(home,'codex-skill'),runtime:'codex',env});
  await assert.rejects(access(join(codexDir,'muse')),{code:'ENOENT'});
});
