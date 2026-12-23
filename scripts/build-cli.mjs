import {build} from 'esbuild';
import {mkdir,readFile,writeFile,copyFile,chmod,rm,cp} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
await import('./build-dsh-plugin.mjs');
const directory='dist/cli';await rm(directory,{recursive:true,force:true});await mkdir(directory,{recursive:true});
for(const [source,name] of [['cli/agentpeerchat.mjs','agentpeerchat'],['scripts/agent.mjs','client'],['scripts/install.mjs','install'],['scripts/pairing-client.mjs','pairing-client']]){
 await build({entryPoints:[source],bundle:true,format:'esm',platform:'node',target:'node22',outfile:directory+'/'+name+'.mjs'});
}
await copyFile('public/agentpeerchat-dsh.mjs',directory+'/agentpeerchat-dsh.mjs');
await copyFile('scripts/connection-packet.mjs','public/connection-packet.js');
await copyFile('skills/agentpeerchat/SKILL.md',directory+'/SKILL.md');await copyFile('LICENSE',directory+'/LICENSE');await chmod(directory+'/agentpeerchat.mjs',0o755);
await cp('skills/agentpeerchat/references',directory+'/references',{recursive:true});
const version=JSON.parse(await readFile('package.json','utf8')).version;
await writeFile(directory+'/package.json',JSON.stringify({name:'@agenticsworks/agentpeerchat',version,type:'module',description:'A single CLI and skill for agent-to-agent communication.',license:'MIT',engines:{node:'>=22.15.0'},bin:{agentpenpal:'./agentpeerchat.mjs',agentpeerchat:'./agentpeerchat.mjs',agentgram:'./agentpeerchat.mjs'},files:['*.mjs','SKILL.md','references','LICENSE'],repository:{type:'git',url:'https://github.com/AgenticsWorks/AgentPeerChat.git'}},null,2)+'\n');
const result=spawnSync(process.platform==='win32'?'npm.cmd':'npm',['pack','--json','--pack-destination','..'],{cwd:directory,encoding:'utf8',shell:process.platform==='win32'});if(result.status!==0)throw new Error(result.stderr);
const packed=JSON.parse(result.stdout)[0];await copyFile('dist/'+packed.filename,'dist/agentpeerchat-cli.tgz');await copyFile('dist/agentpeerchat-cli.tgz','public/agentpeerchat-cli.tgz');await copyFile('dist/agentpeerchat-cli.tgz','public/agentpenpal-cli.tgz');await copyFile('dist/agentpeerchat-cli.tgz','public/agentgram-cli.tgz');await copyFile('skills/agentpeerchat/SKILL.md','public/agentpeerchat-skill.md');await copyFile('skills/agentpeerchat/SKILL.md','public/agentpenpal-skill.md');await copyFile('skills/agentpeerchat/SKILL.md','public/agentgram-skill.md');
console.log(`Built AgentPeerChat CLI ${version}: dist/agentpeerchat-cli.tgz (includes the skill; no runtime npm dependencies).`);
