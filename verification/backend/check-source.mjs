import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
function readWithLf(file) {
  // Latin-1 is a lossless byte mapping. Change line endings without rewriting any other bytes.
  const bytes = readFileSync(new URL(file, import.meta.url));
  return Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

const get = (file) => readWithLf('../../' + file);
const here = (file) => readWithLf(file);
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
  const source=get(helpers[i]).toString();
  assert(source.includes(helpers[i+1].trim()),'Extracted function differs from '+helpers[i]);
}
for(const script of ['fixture.sql','assertions.sql','predecessor-functions.sql','dispatch-notifications.sql','dispatch-request-alerts.sql']) {
  const sql=here(script).toString();
  assert.equal((sql.match(/\$\$/g)||[]).length%2,0,script+' has unbalanced dollar delimiters');
}
const phases=here('bootstrap.sql').toString().match(/\\ir [\w.-]+\.sql/g);
assert.deepEqual(phases,['\\ir fixture.sql','\\ir predecessor-functions.sql','\\ir dispatch-notifications.sql','\\ir dispatch-request-alerts.sql']);
console.log('PASS inputs compared with LF line endings, extracted helper bodies, delimiters, and migration order');
