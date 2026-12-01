import { parseArgs } from 'node:util';
import { DomainError,ensure } from '../core/input.js';
import { Desk,deskCommands } from './desk.js';
import { Terminal } from '../terminal/simulator.js';
import { readInput,printResult } from './files.js';

import { verifyCompletion,verifyOrderCompletion } from '../assurance/transfer-proof.js';

import { verifySlice } from '../assurance/audit-slice.js';

import { inspectTransferredResults,inspectShareResults,verifyShareArtifact,verifyTerminalArtifact } from '../dispatch/terminal-document.js';

const top=['init-desk','init-terminal','observe-terminal','terminal-history','run-terminal','verify-completion',
  'verify-order-completion','verify-audit-slice','verify-terminal-artifact','verify-share-artifact',
  'verify-results','verify-share-results','desk','help'];
const options=Object.fromEntries(
  ['root','terminal','actor','input','output','operation'].map(key=>[key,{type:'string'}]),
);

function requireArg(values,name) {
  const value=values[name];
  ensure(typeof value==='string'&&value.length>0,'INPUT','缺少 --'+name);
  return value;
}

function currentSecond() {
  return Math.floor(Date.now()/1000);
}

function help() {
  return {
    usage:'node app/cli.js <命令> [操作] --root 路径 [--actor 账号] [--input 来件] [--output 新文件]',
    commands:[...top,...deskCommands.map(command=>'desk '+command)],
  };
}

function execute(positionals,values) {
  const [verb,command]=positionals;
  if (!verb||verb==='help') return help();
  ensure(top.includes(verb)&&positionals.length===(verb==='desk'?2:1),'INPUT','未知命令或参数数量错误');
  const body=values.input===undefined?{}:readInput(values.input);
  if (verb==='verify-terminal-artifact') return verifyTerminalArtifact(body);
  if (verb==='verify-share-artifact') return verifyShareArtifact(body);
  if (verb==='verify-results') return inspectTransferredResults(body);
  if (verb==='verify-share-results') return inspectShareResults(body);
  if (verb==='verify-audit-slice') return verifySlice(body);
  if (verb==='verify-completion') return verifyCompletion(body);
  if (verb==='verify-order-completion') return verifyOrderCompletion(body);
  const root=requireArg(values,'root');
  if (verb==='init-desk') return Desk.create(root,body);
  if (verb==='init-terminal') return Terminal.create(root,body);
  if (verb==='observe-terminal'||verb==='terminal-history') {
    const terminal=new Terminal(root);
    try {
      return verb==='terminal-history'?terminal.history(body):terminal.observe(currentSecond(),body);
    } finally {
      terminal.close();
    }
  }
  const desk=new Desk(root);
  try {
    const operator=requireArg(values,'actor');
    if (verb==='desk') return desk.execute(operator,command,body,{operation:values.operation});
    const terminal=new Terminal(requireArg(values,'terminal'));
    try {
      return desk.terminal(operator,terminal,body);
    } finally {
      terminal.close();
    }
  } finally {
    desk.close();
  }
}

try {
  const {positionals,values}=parseArgs({options,allowPositionals:true,strict:true});
  printResult(execute(positionals,values),values.output);
} catch(error) {
  const known=error instanceof DomainError;
  const id=known?error.code:error.code==='EEXIST'?'EXISTS':'FAILURE';
  const message=known?error.message:id==='EXISTS'?'输出路径已经存在':'本地操作没有完成';
  process.stderr.write(JSON.stringify({error:id,message})+'\n');
  process.exitCode=1;
}
