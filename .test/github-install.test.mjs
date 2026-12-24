import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

test('a clean Git source install provides the CLI and scheduled receipt skill', {timeout:180000},()=>{
 const repository=resolve(import.meta.dirname,'..');
 const scratch=mkdtempSync(join(tmpdir(),'agentpeerchat-git-install-'));
 try {
  // Uses the current committed source, without GitHub credentials or network cloning.
  const ref=spawnSync('git',['rev-parse','HEAD'],{cwd:repository,encoding:'utf8'}).stdout.trim();
  const committedPackage=spawnSync('git',['show',ref+':package.json'],{cwd:repository,encoding:'utf8'});
  assert.equal(committedPackage.status,0,committedPackage.stderr);
  const source='git+'+pathToFileURL(repository).href+'#'+ref;
  const npm=process.platform==='win32'?'npm.cmd':'npm';
  const installed=spawnSync(npm,['install','--global','--prefix',scratch,source,'--loglevel','error'],{encoding:'utf8',timeout:150000,shell:process.platform==='win32'});
  assert.equal(installed.status,0,installed.stderr||installed.error?.message);
  const cli=process.platform==='win32'?join(scratch,'agentpeerchat.cmd'):join(scratch,'bin','agentpeerchat');
  const run=args=>spawnSync(cli,args,{encoding:'utf8',shell:process.platform==='win32'});
  const version=run(['--version']);
  assert.equal(version.status,0,version.stderr||version.error?.message);
  assert.equal(version.stdout.trim(),JSON.parse(committedPackage.stdout).version);
  const skill=run(['skill']);
  assert.equal(skill.status,0,skill.stderr||skill.error?.message);
  const committedSkill=spawnSync('git',['show',ref+':skills/agentpeerchat/SKILL.md'],{cwd:repository,encoding:'utf8'});
  assert.equal(committedSkill.status,0,committedSkill.stderr);
  assert.equal(skill.stdout.replaceAll('\r\n','\n'),committedSkill.stdout.replaceAll('\r\n','\n')+'\n','the Git package must include the complete skill from the exact installed revision');
  const help=run(['--help']);
  assert.equal(help.status,0,help.stderr||help.error?.message);
  assert.match(help.stdout,/summary/);
 } finally {rmSync(scratch,{recursive:true,force:true});}
});
