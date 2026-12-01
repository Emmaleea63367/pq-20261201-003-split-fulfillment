import { closeSync,constants,fstatSync,fsyncSync,linkSync,openSync,readFileSync,unlinkSync,writeFileSync } from 'node:fs';
import { dirname,join,basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical,ensure,parseJSON } from '../core/input.js';

export function readInput(path) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    ensure(stat.isFile()&&stat.size<=512*1024,'INPUT','输入必须是限长普通文件');
    return parseJSON(readFileSync(fd,'utf8'));
  } finally {
    closeSync(fd);
  }
}

export function privateOutput(path,result) {
  const temporary=join(dirname(path),'.'+basename(path)+'-'+randomUUID());
  const file=openSync(temporary,'wx',0o600);
  try {
    try {
      writeFileSync(file,canonical(result)+'\n');
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    linkSync(temporary,path);
  } finally {
    unlinkSync(temporary);
  }
}

export function printResult(result,path) {
  if (path===undefined) process.stdout.write(JSON.stringify(result,null,2)+'\n');
  else privateOutput(path,result);
}
