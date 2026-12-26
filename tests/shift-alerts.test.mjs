import test from 'node:test';
import assert from 'node:assert/strict';
import {periods,shouldAsk} from '../shift-alerts.js';
const time=stamp=>Date.parse('2026-12-25T'+stamp+':00-05:00');
test('registration opens one hour early and stops exactly at the boundary',()=>{
  assert.equal(periods(time('04:59'))[2].eligible,false);
  assert.equal(periods(time('05:00'))[2].eligible,true);
  assert.equal(periods(time('13:59'))[1].end,time('14:00'));
  assert.equal(periods(time('14:00'))[0].eligible,false);
  assert.equal(periods(time('21:00'))[2].eligible,true);
});
test('only a job triggers immediate renewal and cooldown lasts fifteen minutes',()=>{
  const end=time('14:00'),pause=end+900000;
  assert.equal(shouldAsk({},end,false,true),true);
  assert.equal(shouldAsk({},end,true,false),false);
  assert.equal(shouldAsk({end},end-1,true,true),false);
  assert.equal(shouldAsk({end},end,false,true),false);
  assert.equal(shouldAsk({end},end,true,true),true);
  assert.equal(shouldAsk({end,pause},pause-1,true,true),false);
  assert.equal(shouldAsk({end,pause},pause,true,true),true);
});
test('overnight uses Eastern time across daylight saving transitions',()=>{
  for(const [date,hours] of [['2026-03-08',7],['2026-11-01',9]]) {
    const shift=periods(Date.parse(date+'T07:30Z'))[1];
    assert.equal(shift.name,'3rd Shift');
    assert.equal(shift.end-shift.start,hours*3600000);
  }
});
