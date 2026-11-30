'use strict';

/**
 * 本地演练：把一份介质按“接收 -> 隔离 -> 确认/释放 -> 回执 -> 回收 -> 更正”走一遍。
 * 只用 records/ 中的合成摘要与洁净性事实，不接受任何可执行内容。
 * 运行：npm run demo
 */

const { join } = require('node:path');
const { loadRecords, QuarantineDesk } = require('./quarantine.cjs');

const directory = join(__dirname, 'records');
const frame = new QuarantineDesk({ ...loadRecords(directory), now: 15 });

function show(label, value) {
  console.log(`\n== ${label} ==`);
  console.log(JSON.stringify(value, null, 2));
}

const received = frame.receive('stick-a', { at: 15 });
show('接收 stick-a（dock-5）', {
  receipt: received.receipt,
  session: received.session,
  files: received.items.map((item) => ({
    id: item.id,
    name: item.file.name,
    digest: item.file.digest,
    type: item.file.type,
    stage: item.stage,
    reason: item.block?.detail ?? '扫描通过',
  })),
  retained_units: frame.retainedUnits(),
  free_units: received.free_units,
});

const first = frame.release('job-1', 'hash-a', { at: 16 });
show('job-1 领取 hash-a', {
  delivery: first.id,
  status: first.status,
  source: first.source,
  result: first.result,
});

try {
  frame.release('job-1', 'hash-a', { at: 17 });
} catch (error) {
  show('回执未回时重试被拒', { rejected: error.message });
}

show('job-1 查原交付', frame.checkDelivery(first.id));

show('人工确认 hash-c 的独立完整证据', frame.confirm({
  id: 'confirmation-c',
  digest: 'hash-c',
  coverage: 'whole',
  evidence: 'lab-register-9',
  at: 20,
}).items.map((item) => ({ id: item.id, name: item.file.name, stage: item.stage })));

const second = frame.release('job-1', 'hash-c', { at: 21 });
const shared = frame.release('job-2', 'hash-a', { at: 22 });
show('共用 hash-a：job-2 的独立交付', {
  delivery: shared.id,
  job: shared.job,
  result: shared.result.digest,
});
show('job-2 视角', frame.viewForJob('job-2'));

show('回执', [
  frame.receipt(first.id, { at: 30, accepted: true, note: '已核对' }),
  frame.receipt(second.id, { at: 31, accepted: true, note: '已核对' }),
].map((entry) => ({ delivery: entry.id, status: entry.status, ack_at: entry.ack_at })));

show('尝试回收：hash-c 已回执且无人再领，可回收；hash-a 因 job-2 仍可领取而暂留', frame.reclaimClosed({ at: 32 }));
frame.receipt(shared.id, { at: 33, accepted: true, note: '已核对' });
show('job-2 回执后回收 hash-a', frame.reclaimClosed({ at: 34 }));

show('回收后核对历史与可再次领取的引用', {
  history: frame.history('job-1').map((entry) => ({
    delivery: entry.id,
    status: entry.status,
    digest: entry.digest,
    content_retained: entry.item.content_retained,
  })),
  references: frame.references('job-1').map((entry) => ({
    digest: entry.digest,
    status: entry.status,
    delivery: entry.delivery,
  })),
});

show('规则更新', frame.applyChange('change', 60));
show('job-1 视角（hash-c 交下游复核）', frame.viewForJob('job-1'));

const reread = frame.reconnect('stick-a', { at: 70 });
show('重新接入核对', {
  receipt: reread.receipt,
  files: reread.files.map((file) => ({
    name: file.name,
    digest: file.digest,
    previous: file.previous,
    proposal: file.proposal,
  })),
});
const original = frame.resolveReconnect(reread.receipt, 'hash-a', 'original', { at: 71, note: '同一文件' });
show('核实为原文件', { item: original.id, reread: original.identity.reread, content_retained: original.content_retained });

show('审计摘要', {
  now: frame.now,
  active_policy: frame.activePolicy,
  retained_units: frame.retainedUnits(),
  events: frame.events.map((event) => `${event.at} ${event.type}`),
});
