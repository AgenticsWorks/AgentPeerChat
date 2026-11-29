// Only persist generic diagnostics: provider output can contain credentials.
export function validateRuntimeResult(output,protocol){
 let completed=false;
 for(const line of output.split('\n')){
  let event;try{event=JSON.parse(line);}catch{continue;}
  if(!event||typeof event!=='object')continue;
  if(event.type==='result'&&(event.is_error||event.permission_denials?.length)||event.type==='turn.failed')
   throw Error('Model runtime failed or denied required tools. Messages remain pending; inspect runtime permissions.');
  // The Muse flag runner never runs a model turn: its success marker is the
  // flag-file write it reports. The Muse turn itself runs later, woken by
  // the watcher, and its reply + ACK are verified separately.
  if(protocol==='muse-hook'&&event.type==='muse-hook-flag'&&event.ok===true)completed=true;
  if(protocol==='codex'&&event.type==='turn.completed'||protocol==='claude'&&event.type==='result'&&event.subtype==='success'&&event.is_error===false)completed=true;
 }
 // The flag runner's result is printed by the CLI wrapper as one pretty
 // JSON document, not JSONL, so the line scan above cannot see it. Accept
 // the whole output as a single muse-hook-flag document too.
 if(protocol==='muse-hook'&&!completed){
  try{const whole=JSON.parse(output);if(whole&&whole.type==='muse-hook-flag'&&whole.ok===true)completed=true;}catch{/* Not a single JSON document; the line scan already decided. */}
 }
 if(protocol&&!completed)throw Error('Model runtime did not report successful completion. Check runtime login and output format; messages remain pending.');
}
