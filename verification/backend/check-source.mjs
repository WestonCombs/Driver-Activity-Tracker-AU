import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const get=(file)=>readFileSync(new URL('../../'+file,import.meta.url));
const here=(file)=>readFileSync(new URL(file,import.meta.url));
for(const [file, original] of [
  ['dispatch-notifications.sql','supabase/dispatch-notifications.sql'],
  ['dispatch-request-alerts.sql','supabase/dispatch-request-alerts.sql'],
  ['worker.mjs','gateway/worker.js']
]){
  const bytes=here(file);
  assert.deepEqual(bytes,get(original),file);
  console.log(createHash('sha256').update(bytes).digest('hex'),file);
}
const helpers=here('predecessor-functions.sql').toString().split(/^-- (supabase\/[^\n]+)\n/m);
assert.equal((helpers.length-1)/2,15);
for(let i=1;i<helpers.length;i+=2){
  const source=get(helpers[i]).toString().replaceAll('\r\n','\n');
  assert(source.includes(helpers[i+1].trim()),'Extracted function differs from '+helpers[i]);
}
for(const script of ['fixture.sql','assertions.sql','predecessor-functions.sql','dispatch-notifications.sql','dispatch-request-alerts.sql']) {
  const sql=here(script).toString();
  assert.equal((sql.match(/\$\$/g)||[]).length%2,0,script+' has unbalanced dollar delimiters');
}
const phases=here('bootstrap.sql').toString().match(/\\ir [\w.-]+\.sql/g);
assert.deepEqual(phases,['\\ir fixture.sql','\\ir predecessor-functions.sql','\\ir dispatch-notifications.sql','\\ir dispatch-request-alerts.sql']);
console.log('PASS byte-for-byte inputs, extracted helper bodies, delimiters, and migration order');
