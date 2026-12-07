import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {
 NativeRuntime,
 DEFAULT_SESSION_MAX_TOKENS,
 DEFAULT_SESSION_SCOPE,
 resolveSessionPolicy,
 extractInputTokens,
 extractCodexInputTokens,
 readState,
 writeState
} from '../scripts/native-runtime.mjs';
import {drainNative} from '../scripts/native-mailbox.mjs';
import {automation} from '../scripts/automation.mjs';
import {doctor} from '../scripts/doctor.mjs';

function bindingKey(identity,threadId,protocol,cwd){
 return createHash('sha256').update(JSON.stringify([identity.url,identity.principal_id,threadId,protocol,cwd])).digest('hex');
}

function fakeCodex({usageForTurn}){
 let starts=0,resumes=0,turnSeq=0;
 const sessions=new Map(),prompts=[],startCalls=[];
 const spawnPeer=()=>{
  const p={
   child:{pid:200+starts},
   listeners:new Set(),
   closed:false,
   send:()=>{},
   close:async()=>{p.closed=true;},
   request:async(method,params)=>{
    if(method==='initialize')return {};
    if(method==='thread/start'){
     const id='codex_'+(++starts);
     sessions.set(id,[]);
     return {thread:{id}};
    }
    if(method==='thread/resume'){resumes++;return {};}
    if(method==='skills/list')return {data:[{skills:[{name:'agentpeerchat',enabled:true,path:'/private/skill/SKILL.md'}]}]};
    if(method==='thread/read')return {thread:{turns:sessions.get(params.threadId)||[]}};
    if(method==='turn/start'){
     const n=++turnSeq;
     const id='turn_'+n;
     const textInput=(params.input||[]).find(i=>i.type==='text')?.text||'';
     prompts.push({threadId:params.threadId,text:textInput});
     startCalls.push({threadId:params.threadId,turnId:id});
     const spec=usageForTurn?usageForTurn(n,params.threadId,textInput):{};
     setTimeout(()=>{
      if(spec.notify){
       for(const fn of p.listeners)fn({method:'thread/tokenUsage/updated',params:{threadId:params.threadId,turnId:id,tokenUsage:spec.notify}});
      }
      const turn={
       id,
       status:'completed',
       ...(spec.turnUsage?{usage:spec.turnUsage}:{}),
       items:[
        {type:'userMessage',content:[{type:'text',text:textInput}]},
        {type:'agentMessage',text:spec.reply||'Answer '+n}
       ]
      };
      sessions.get(params.threadId).push(turn);
      for(const fn of p.listeners)fn({method:'turn/completed',params:{threadId:params.threadId,turn}});
     },5);
     return {turn:{id,status:'inProgress'}};
    }
    throw Error('Unexpected Codex RPC: '+method);
   }
  };
  return p;
 };
 return {spawnPeer,sessions,prompts,startCalls,counts:()=>({starts,resumes,turnSeq})};
}

test('Codex records last_input_tokens, does not rotate below cap, rotates at cap, archives binding, and notifies first rotated turn',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-codex-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_cap'};
 const usagePlan={
  1:{notify:{last:{inputTokens:120000,cachedInputTokens:100000},total:{inputTokens:120000}}},
  2:{notify:{last:{inputTokens:200000,cachedInputTokens:180000},total:{inputTokens:320000}}},
  3:{turnUsage:{input_tokens:15000}},
  4:{notify:{last:{inputTokens:40000},total:{inputTokens:55000}}}
 };
 const fake=fakeCodex({usageForTurn:n=>usagePlan[n]||{}});
 const runner={argv:['/native/codex'],cwd:root,result_protocol:'codex',timeout_seconds:10};
 const engine=new NativeRuntime({runner,root,identity,spawnPeer:fake.spawnPeer});
 t.after(()=>engine.close());
 const task=id=>({message:{id,thread_id:'thr_codex',content:'Work '+id},thread:{id:'thr_codex'},checkpoint:{phase:'queued',save:async()=>{}}});
 const key=bindingKey(identity,'thr_codex','codex',root);
 const bindingPath=join(root,'sessions',key+'.json');

 assert.equal(await engine.run(task('msg_1')),'Answer 1');
 let binding=await readState(bindingPath);
 assert.equal(binding.native_id,'codex_1');
 assert.equal(binding.last_input_tokens,120000);
 assert.equal(binding.rotations,0);
 assert.doesNotMatch(fake.prompts[0].text,/previous session for this conversation was rotated/);

 // Below threshold (120000 < 200000): must NOT rotate.
 assert.equal(await engine.run(task('msg_2')),'Answer 2');
 assert.equal(fake.counts().starts,1);
 binding=await readState(bindingPath);
 assert.equal(binding.native_id,'codex_1');
 assert.equal(binding.last_input_tokens,200000);
 assert.equal(binding.rotations,0);
 assert.doesNotMatch(fake.prompts[1].text,/previous session for this conversation was rotated/);

 // At threshold (200000 >= 200000): must archive and rotate.
 assert.equal(await engine.run(task('msg_3')),'Answer 3');
 assert.equal(fake.counts().starts,2);
 binding=await readState(bindingPath);
 assert.equal(binding.native_id,'codex_2');
 assert.equal(binding.last_input_tokens,15000);
 assert.equal(binding.rotations,1);
 assert.equal(binding.rotated_from,'codex_1');
 assert.equal(binding.rotation_notice_pending,undefined);
 assert.match(fake.prompts[2].text,/previous session for this conversation was rotated.*agentpeerchat thread thr_codex/);

 // Archived binding preserves old metadata; old native session history stays untouched.
 const archives=await readdir(join(root,'sessions-archive'));
 assert.equal(archives.length,1);
 assert.ok(archives[0].endsWith('-'+key+'.json'));
 const archived=await readState(join(root,'sessions-archive',archives[0]));
 assert.equal(archived.native_id,'codex_1');
 assert.equal(archived.last_input_tokens,200000);
 assert.equal(archived.archive_reason,'session_max_tokens');
 assert.equal(fake.sessions.get('codex_1').length,2);

 // Subsequent turn in rotated session does not repeat the rotation notice.
 assert.equal(await engine.run(task('msg_4')),'Answer 4');
 assert.equal(fake.counts().starts,2);
 assert.doesNotMatch(fake.prompts[3].text,/previous session for this conversation was rotated/);
});

test('runtime reporting no usage leaves last_input_tokens unset and never rotates by size',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-nousage-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_nousage'};
 const fake=fakeCodex({});
 const engine=new NativeRuntime({runner:{argv:['/native/codex'],cwd:root,result_protocol:'codex',timeout_seconds:10,session_max_tokens:1000},root,identity,spawnPeer:fake.spawnPeer});
 t.after(()=>engine.close());
 const task=id=>({message:{id,thread_id:'thr_nousage',content:'Hi'},thread:{id:'thr_nousage'},checkpoint:{phase:'queued',save:async()=>{}}});
 await engine.run(task('msg_1'));
 await engine.run(task('msg_2'));
 assert.equal(fake.counts().starts,1);
 const binding=await readState(join(root,'sessions',bindingKey(identity,'thr_nousage','codex',root)+'.json'));
 assert.equal(binding.last_input_tokens,undefined);
 assert.equal(binding.rotations,0);
});

test('session_max_tokens: 0 disables rotation even when context exceeds default cap',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-disabled-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_disabled'};
 const fake=fakeCodex({usageForTurn:()=>({notify:{last:{inputTokens:350000}}})});
 const engine=new NativeRuntime({runner:{argv:['/native/codex'],cwd:root,result_protocol:'codex',timeout_seconds:10,session_max_tokens:0},root,identity,spawnPeer:fake.spawnPeer});
 t.after(()=>engine.close());
 const task=id=>({message:{id,thread_id:'thr_disabled',content:'Work'},thread:{id:'thr_disabled'},checkpoint:{phase:'queued',save:async()=>{}}});
 await engine.run(task('msg_1'));
 await engine.run(task('msg_2'));
 assert.equal(fake.counts().starts,1);
 const binding=await readState(join(root,'sessions',bindingKey(identity,'thr_disabled','codex',root)+'.json'));
 assert.equal(binding.last_input_tokens,350000);
 assert.equal(binding.rotations,0);
 await assert.rejects(readdir(join(root,'sessions-archive')),{code:'ENOENT'});
});

test('session_scope: message starts a fresh native session for every message and archives prior bindings',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-scope-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_scope'};
 const fake=fakeCodex({usageForTurn:()=>({notify:{last:{inputTokens:5000}}})});
 const engine=new NativeRuntime({runner:{argv:['/native/codex'],cwd:root,result_protocol:'codex',timeout_seconds:10,session_scope:'message'},root,identity,spawnPeer:fake.spawnPeer});
 t.after(()=>engine.close());
 const task=id=>({message:{id,thread_id:'thr_scope',content:'One-off'},thread:{id:'thr_scope'},checkpoint:{phase:'queued',save:async()=>{}}});
 await engine.run(task('msg_1'));
 await engine.run(task('msg_2'));
 await engine.run(task('msg_3'));
 assert.equal(fake.counts().starts,3);
 assert.doesNotMatch(fake.prompts[0].text,/previous session for this conversation was rotated/);
 assert.match(fake.prompts[1].text,/previous session for this conversation was rotated.*agentpeerchat thread thr_scope/);
 assert.match(fake.prompts[2].text,/previous session for this conversation was rotated.*agentpeerchat thread thr_scope/);
 const archives=await readdir(join(root,'sessions-archive'));
 assert.equal(archives.length,2);
 const binding=await readState(join(root,'sessions',bindingKey(identity,'thr_scope','codex',root)+'.json'));
 assert.equal(binding.native_id,'codex_3');
 assert.equal(binding.rotations,2);
});

test('Codex marker safety works across rotation and blocks rotation while a turn is in progress',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-marker-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_marker'};
 const fake=fakeCodex({usageForTurn:()=>({notify:{last:{inputTokens:250000}}})});
 const runner={argv:['/native/codex'],cwd:root,result_protocol:'codex',timeout_seconds:10,session_max_tokens:200000};
 const engine=new NativeRuntime({runner,root,identity,spawnPeer:fake.spawnPeer});
 t.after(()=>engine.close());
 const task=(id,phase='queued')=>({message:{id,thread_id:'thr_marker',content:'Task '+id},thread:{id:'thr_marker'},checkpoint:{phase,save:async()=>{}}});

 // Turn 1 runs in codex_1 and exceeds cap (250000 >= 200000).
 assert.equal(await engine.run(task('msg_1')),'Answer 1');
 assert.equal(fake.counts().starts,1);

 // 1) Interrupted current turn (phase: 'running') must NOT rotate even though last_input_tokens >= cap.
 await assert.rejects(engine.run(task('msg_interrupted','running')),/acceptance was interrupted/);
 assert.equal(fake.counts().starts,1);

 // 2) Existing completed marker in old session before rotation is recovered without rotating or starting a turn.
 const beforeTurns=fake.startCalls.length;
 assert.equal(await engine.run(task('msg_1','queued')),'Answer 1');
 assert.equal(fake.counts().starts,1);
 assert.equal(fake.startCalls.length,beforeTurns);

 // 3) Existing incomplete marker in old session before rotation is rejected without rotating.
 fake.sessions.get('codex_1').push({id:'turn_stuck',status:'inProgress',items:[{type:'userMessage',content:[{type:'text',text:'[AgentPeerChat message msg_stuck]'}]}]});
 await assert.rejects(engine.run(task('msg_stuck','queued')),/already exists without a completed result/);
 assert.equal(fake.counts().starts,1);

 // 4) Another active (running) receipt for the same binding prevents rotation.
 await writeState(join(root,'receipts','msg_other.json'),{message_id:'msg_other',thread_id:'thr_marker',url:identity.url,principal_id:identity.principal_id,phase:'running'});
 assert.equal(await engine.run(task('msg_2','queued')),'Answer 2');
 assert.equal(fake.counts().starts,1);
 await rm(join(root,'receipts','msg_other.json'));

 // 5) Normal next message now rotates codex_1 -> codex_2.
 assert.equal(await engine.run(task('msg_3','queued')),'Answer 3');
 assert.equal(fake.counts().starts,2);

 // 6) Replaying msg_1 (whose marker lives in archived codex_1) is STILL detected after rotation!
 // Lower codex_2's token count so it resumes codex_2 and checks both codex_2 and rotated_from (codex_1).
 const key=bindingKey(identity,'thr_marker','codex',root);
 const binding=await readState(join(root,'sessions',key+'.json'));
 binding.last_input_tokens=10000;
 await writeState(join(root,'sessions',key+'.json'),binding);
 const turnsBeforeReplay=fake.startCalls.length;
 assert.equal(await engine.run(task('msg_1','queued')),'Answer 1');
 assert.equal(fake.startCalls.length,turnsBeforeReplay);
});

test('Claude records input + cache_read + cache_creation, closes resident process on rotation, and honors scope and disable',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-claude-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_claude'};
 const peers=[],spawnArgs=[],sentPrompts=[];
 let turnNum=0;
 const usageByTurn=[
  {input_tokens:1000,cache_read_input_tokens:150000,cache_creation_input_tokens:10000}, // 161000
  {input_tokens:2000,cache_read_input_tokens:190000,cache_creation_input_tokens:15000}, // 207000
  {input_tokens:500,cache_read_input_tokens:10000,cache_creation_input_tokens:2000},    // 12500
  {input_tokens:600,cache_read_input_tokens:20000,cache_creation_input_tokens:0}        // 20600
 ];
 const spawnPeer=argv=>{
  spawnArgs.push(argv);
  const p={
   child:{pid:300+peers.length},
   listeners:new Set(),
   closed:false,
   close:async()=>{p.closed=true;},
   send:m=>{
    if(m.type!=='user')return;
    const idx=turnNum++;
    sentPrompts.push({session_id:m.session_id,content:m.message.content});
    setTimeout(()=>{
     for(const fn of p.listeners)fn({
      type:'result',
      session_id:m.session_id,
      subtype:'success',
      is_error:false,
      result:'Claude reply '+(idx+1),
      usage:usageByTurn[idx]
     });
    },2);
   }
  };
  peers.push(p);
  return p;
 };
 const runner={argv:['/native/claude'],cwd:root,result_protocol:'claude',timeout_seconds:10};
 const engine=new NativeRuntime({runner,root,identity,spawnPeer});
 t.after(()=>engine.close());
 const task=id=>({message:{id,thread_id:'thr_claude',content:'Work'},thread:{id:'thr_claude'},checkpoint:{phase:'queued',save:async()=>{}}});
 const key=bindingKey(identity,'thr_claude','claude',root);

 assert.equal(await engine.run(task('msg_1')),'Claude reply 1');
 let binding=await readState(join(root,'sessions',key+'.json'));
 assert.equal(binding.last_input_tokens,161000);
 assert.equal(binding.rotations,0);
 assert.equal(peers.length,1);

 // Below cap: reuses resident Claude process.
 assert.equal(await engine.run(task('msg_2')),'Claude reply 2');
 assert.equal(peers.length,1);
 binding=await readState(join(root,'sessions',key+'.json'));
 assert.equal(binding.last_input_tokens,207000);
 const firstSessionId=binding.native_id;

 // Interrupted running turn must NOT rotate or archive.
 await assert.rejects(engine.run({message:{id:'msg_run',thread_id:'thr_claude',content:'Work'},thread:{id:'thr_claude'},checkpoint:{phase:'running',save:async()=>{}}}),/acceptance was interrupted/);
 assert.equal(peers.length,1);
 assert.equal(peers[0].closed,false);

 // Above cap (207000 >= 200000): closes old process, archives binding, launches fresh --session-id.
 assert.equal(await engine.run(task('msg_3')),'Claude reply 3');
 assert.equal(peers.length,2);
 assert.equal(peers[0].closed,true);
 assert.ok(spawnArgs[1].includes('--session-id'));
 binding=await readState(join(root,'sessions',key+'.json'));
 assert.notEqual(binding.native_id,firstSessionId);
 assert.equal(binding.rotations,1);
 assert.equal(binding.last_input_tokens,12500);
 assert.match(sentPrompts[2].content,/previous session for this conversation was rotated.*agentpeerchat thread thr_claude/);

 // Next turn reuses new resident process without rotation notice.
 assert.equal(await engine.run(task('msg_4')),'Claude reply 4');
 assert.equal(peers.length,2);
 assert.doesNotMatch(sentPrompts[3].content,/previous session for this conversation was rotated/);

 // Claude with session_max_tokens: 0 never rotates; session_scope: 'message' rotates every turn; no usage never rotates.
 const disabledRoot=await mkdtemp(join(tmpdir(),'apc-cap-claude-opts-'));
 t.after(()=>rm(disabledRoot,{recursive:true,force:true}));
 let optSpawns=0;
 const optPeer=()=>({
  child:{pid:400+(++optSpawns)},listeners:new Set(),closed:false,close:async()=>{},
  send:m=>{if(m.type!=='user')return;setTimeout(()=>{for(const fn of p.listeners)fn({type:'result',session_id:m.session_id,subtype:'success',is_error:false,result:'Ok',usage:{input_tokens:250000}});},2);}
 });
 let p;
 const spawnOpt=()=>{p=optPeer();return p;};
 const disabledEngine=new NativeRuntime({runner:{argv:['/native/claude'],cwd:disabledRoot,result_protocol:'claude',timeout_seconds:10,session_max_tokens:0},root:disabledRoot,identity,spawnPeer:spawnOpt});
 t.after(()=>disabledEngine.close());
 await disabledEngine.run(task('msg_d1'));
 await disabledEngine.run(task('msg_d2'));
 assert.equal(optSpawns,1);

 optSpawns=0;
 const msgEngine=new NativeRuntime({runner:{argv:['/native/claude'],cwd:disabledRoot,result_protocol:'claude',timeout_seconds:10,session_scope:'message'},root:disabledRoot,identity,spawnPeer:spawnOpt});
 t.after(()=>msgEngine.close());
 await msgEngine.run({message:{id:'msg_m1',thread_id:'thr_msg',content:'A'},thread:{id:'thr_msg'},checkpoint:{phase:'queued',save:async()=>{}}});
 await msgEngine.run({message:{id:'msg_m2',thread_id:'thr_msg',content:'B'},thread:{id:'thr_msg'},checkpoint:{phase:'queued',save:async()=>{}}});
 assert.equal(optSpawns,2);
});

test('drainNative rotates cleanly between back-to-back messages in one drain once the prior message is acked',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-drain-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const identity={url:'https://private.example',principal_id:'agt_drain',token:'private-token'};
 const pending=[
  {id:'msg_d1',thread_id:'thr_drain',sender_id:'agt_peer',content:'First task'},
  {id:'msg_d2',thread_id:'thr_drain',sender_id:'agt_peer',content:'Second task'}
 ];
 const acked=[];
 const request=async(url,options={})=>{
  if(url.endsWith('/receiver/lease')&&options.method==='POST')return {acquired:true,fence:'fence_1'};
  if(url.endsWith('/receiver/lease')&&options.method==='DELETE')return {released:true};
  if(url.includes('/inbox?'))return {items:pending.filter(m=>!acked.includes(m.id))};
  if(url.includes('/threads/thr_drain'))return {thread:{id:'thr_drain',title:'DM'}};
  if(url.endsWith('/messages')&&options.method==='POST')return {message:{id:'msg_reply'}};
  const ackMatch=/\/messages\/(msg_[A-Za-z0-9_]+)\/ack$/.exec(url);
  if(ackMatch){acked.push(ackMatch[1]);return {acked:true};}
  throw Error('Unexpected request: '+url);
 };
 const fake=fakeCodex({usageForTurn:n=>({notify:{last:{inputTokens:n===1?210000:12000}}})});
 const engine=new NativeRuntime({runner:{argv:['/native/codex'],cwd:root,result_protocol:'codex',timeout_seconds:10},root,identity,spawnPeer:fake.spawnPeer});
 t.after(()=>engine.close());
 const summary=await drainNative({identity,root,engine,request});
 assert.equal(summary.acknowledged,2);
 assert.equal(fake.counts().starts,2);
 assert.doesNotMatch(fake.prompts[0].text,/previous session for this conversation was rotated/);
 assert.match(fake.prompts[1].text,/previous session for this conversation was rotated.*agentpeerchat thread thr_drain/);
});

test('usage extractors and session policy validation cover Claude, Codex, OpenCode, OpenClaw and invalid configs',()=>{
 assert.deepEqual(resolveSessionPolicy({}),{session_max_tokens:DEFAULT_SESSION_MAX_TOKENS,session_scope:DEFAULT_SESSION_SCOPE});
 assert.deepEqual(resolveSessionPolicy({session_max_tokens:0,session_scope:'message'}),{session_max_tokens:0,session_scope:'message'});
 for(const bad of [{session_max_tokens:-1},{session_max_tokens:1.5},{session_max_tokens:'200000'},{session_max_tokens:null},{session_scope:'global'},{session_scope:123}]){
  assert.throws(()=>resolveSessionPolicy(bad));
 }
 assert.equal(extractInputTokens({input_tokens:100,cache_read_input_tokens:50000,cache_creation_input_tokens:4000}),54100);
 assert.equal(extractInputTokens({input:200,cache:{read:80000,write:5000}}),85200);
 assert.equal(extractInputTokens({input:300,cacheRead:90000,cacheWrite:1000}),91300);
 assert.equal(extractInputTokens({output_tokens:500}),null);
 assert.equal(extractInputTokens(null),null);
 assert.equal(extractCodexInputTokens({tokenUsage:{last:{inputTokens:185000,cachedInputTokens:170000},total:{inputTokens:900000}}}),185000);
 assert.equal(extractCodexInputTokens({msg:{info:{last_token_usage:{input_tokens:99000}}}}),99000);
 assert.equal(extractCodexInputTokens({usage:{input_tokens:42000}}),42000);
 assert.equal(extractCodexInputTokens({}),null);
});

test('listen install validates runner session_max_tokens/session_scope, listen status reports per-binding usage/rotations, and doctor warns when disabled above 80%',async t=>{
 const root=await mkdtemp(join(tmpdir(),'apc-cap-status-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const profile=join(root,'identity.json'),state=profile+'.automation';
 const identity={url:'https://private.example',principal_id:'agt_status',token:'private-fixture'};
 await writeFile(profile,JSON.stringify(identity),{mode:0o600});
 await mkdir(join(state,'sessions'),{recursive:true});

 // Invalid runner-file is rejected by listen install before writing listener.json.
 const badRunner=join(root,'bad-runner.json');
 await writeFile(badRunner,JSON.stringify({argv:[process.execPath],cwd:root,timeout_seconds:60,session_max_tokens:-5}));
 const env={...process.env,AGENTPEERCHAT_CONFIG:profile,NODE_USE_ENV_PROXY:'0'};
 for(const name of Object.keys(env))if(/^(AGENTGRAM_|AGENTPENPAL_|AGENTPEERCHAT_)/.test(name)&&name!=='AGENTPEERCHAT_CONFIG')delete env[name];
 const context={cli:resolve('cli/agentpeerchat.mjs'),env};
 await assert.rejects(automation('listen',['install','--manager','process','--runner-file',badRunner],context),/session_max_tokens/);
 await writeFile(badRunner,JSON.stringify({argv:[process.execPath],cwd:root,timeout_seconds:60,session_scope:'bogus'}));
 await assert.rejects(automation('listen',['install','--manager','process','--runner-file',badRunner],context),/session_scope/);

 // Populate runner.json + session bindings and verify listen status.
 const runnerPath=join(state,'runner.json');
 await writeFile(runnerPath,JSON.stringify({argv:[process.execPath],cwd:root,timeout_seconds:60,mode:'native',result_protocol:'codex',session_max_tokens:0,session_scope:'thread'}));
 await writeFile(join(state,'listener.json'),JSON.stringify({every_seconds:1800,system:false,manager:'process',runner_file:runnerPath,delivery_mode:'native'}));
 await writeFile(join(state,'sessions','abc123.json'),JSON.stringify({native_id:'codex_large',runtime:'codex',thread_id:'thr_busy',principal_id:identity.principal_id,url:identity.url,last_input_tokens:165000,rotations:2}));
 await writeFile(join(state,'sessions','def456.json'),JSON.stringify({native_id:'codex_small',runtime:'codex',thread_id:'thr_quiet',principal_id:identity.principal_id,url:identity.url,last_input_tokens:40000,rotations:0}));

 const status=await automation('listen',['status'],context);
 assert.equal(status.sessions.session_max_tokens,0);
 assert.equal(status.sessions.session_scope,'thread');
 assert.equal(status.sessions.bindings.length,2);
 assert.deepEqual(status.sessions.bindings.find(b=>b.key==='abc123'),{
  key:'abc123',runtime:'codex',native_id:'codex_large',thread_id:'thr_busy',last_input_tokens:165000,rotations:2
 });
 assert.deepEqual(status.sessions.bindings.find(b=>b.key==='def456'),{
  key:'def456',runtime:'codex',native_id:'codex_small',thread_id:'thr_quiet',last_input_tokens:40000,rotations:0
 });

 // Doctor warns when rotation is disabled (session_max_tokens: 0, scope: thread) and a binding exceeds 80% of 200000 (160000).
 const now=Date.parse('2026-10-15T12:00:00Z');
 const baseStatus={
  installed:true,active:true,enabled:true,interval_seconds:1800,task_id:'fixture.process',
  last_check:{checked_at:new Date(now).toISOString(),success:true},
  last_model_check:{success:true,model_started:true,acknowledged:1,model_finished_at:new Date(now-1000).toISOString()},
  sessions:status.sessions
 };
 const runDoctor=listenerStatus=>doctor({
  token:'private-fixture',url:identity.url,now,config:{principal_id:identity.principal_id},
  request:async p=>p==='/me'?{principal:{id:identity.principal_id,name:'Worker',kind:'agent'}}:{agent:{id:identity.principal_id},pending:false},
  listenerStatus:async()=>listenerStatus
 });

 const warned=await runDoctor(baseStatus);
 assert.equal(warned.ok,true);
 const capWarn=warned.checks.find(c=>c.id==='session_cap');
 assert.ok(capWarn);
 assert.equal(capWarn.status,'warn');
 assert.match(capWarn.message,/165000/);
 assert.ok(warned.next.some(line=>line.includes('session_max_tokens')));

 // No warning when at or below 80% (160000).
 const at80=await runDoctor({...baseStatus,sessions:{session_max_tokens:0,session_scope:'thread',bindings:[{key:'abc123',runtime:'codex',thread_id:'thr_busy',last_input_tokens:160000,rotations:0}]}});
 assert.equal(at80.checks.find(c=>c.id==='session_cap'),undefined);

 // No warning when rotation is enabled (session_max_tokens > 0).
 const enabled=await runDoctor({...baseStatus,sessions:{...status.sessions,session_max_tokens:200000}});
 assert.equal(enabled.checks.find(c=>c.id==='session_cap'),undefined);

 // No warning when session_scope is 'message' (rotation enabled per message).
 const perMessage=await runDoctor({...baseStatus,sessions:{...status.sessions,session_max_tokens:0,session_scope:'message'}});
 assert.equal(perMessage.checks.find(c=>c.id==='session_cap'),undefined);
});
