import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const folders=['app','core','terminal','dispatch','assurance','tests'];
let count=0;
for (const folder of folders) {
  for (const name of readdirSync(join(root,folder)).filter(file=>file.endsWith('.js')).sort()) {
    const result=spawnSync(process.execPath,['--check',join(root,folder,name)],{stdio:'inherit'});
    if (result.error) throw result.error;
    if (result.status!==0) throw new Error('源码语法无效：'+name);
    count++;
  }
}
console.log(JSON.stringify({checked:count}));
