import type { MigrationReview, Snapshot } from '../shared/model';
import { button, callout, escape } from './dom';
import { icon } from './icons';
import { panel, priorFeatures, themes } from './panels';
import { period } from './status';

const origin = {
  primary:'旧版主设置', backup:'旧版备份', other:'历史目录中的主设置', otherBackup:'历史目录中的备份',
  missing:'未找到旧设置', damaged:'无法完整读取旧设置', imported:'已经导入过旧设置',
};
const caution = {
  primary:'', backup:'主设置不可用。备份可能遗漏近期的排除项。',
  other:'旧版常用目录没有可用的主设置。请确认这组偏好属于你。',
  otherBackup:'这份备份可能来自其他安装，也可能遗漏近期的排除项。',
  damaged:'请先备份原文件，检查读取权限和排除名单。修复后可以重新读取。',
  missing:'文件可能已经移动。请检查旧客户端的配置目录后再试。',
  imported:'本机不会重复导入。可以在设置中调整已导入的内容。',
};
export function migrationPlan(s: Snapshot, m: MigrationReview) {
  const known = !['damaged','missing','imported'].includes(m.source);
  const total = s.scope.excluded.length + m.added.length;
  const changed = m.theme !== s.prefs.theme || m.interval !== s.prefs.interval || !!m.added.length;
  return {known,total,changed,ready:known && changed && total <= 64,confirm:m.source !== 'primary'};
}

function row(label: string, before: string, after: string) {
  const same = before === after;
  return `<tr><th scope="row">${label}</th><td>${before}</td>
    <td class="${same ? '' : 'changed'}">${same ? '不变' : after}</td></tr>`;
}

export function migrationPage(s: Snapshot, m: MigrationReview) {
  const {known,total,changed,ready,confirm} = migrationPlan(s,m);
  const heading = `<h2 class="question">${origin[m.source]}</h2>
    ${confirm ? `<p class="warning">${caution[m.source]}</p>` : ''}`;
  const reload = button('review-import','重新读取','inline','retry',16);
  if (!known) return panel('核对导入内容',heading + (m.source === 'imported' ? '' : reload),
    button('cancel','返回上一级','primary'));
  const current = s.scope.excluded.length;
  const names = m.added.map(x => `<li><bdi dir="ltr">${escape(x)}</bdi></li>`).join('');
  const body = `${heading}
    <table class="migration-diff" aria-label="导入前后的设置">
      <thead><tr><td></td><th scope="col">本机</th><th scope="col">导入后</th></tr></thead>
      <tbody>${row('外观',themes[s.prefs.theme],themes[m.theme])}
      ${row('发送间隔',period(s.prefs.interval),period(m.interval))}
      ${row('排除应用',current+' 个',total+' 个')}</tbody>
    </table>
    ${total > 64 ? '<p class="warning">合并后超过 64 项，无法导入。请先核对两份名单，不会截断或替换。</p>'
      : !changed ? '<p>两边支持的设置一致，没有需要导入的改动。</p>' : ''}
    ${names ? `<details class="added-rules"><summary>${icon('right',15)}新增 ${m.added.length} 个应用，保留本机 ${current} 个</summary>
      <ul class="rules">${names}</ul></details>` : '<p class="fine">排除名单保持不变。</p>'}
    ${priorFeatures(m.priorFeatures)}
    <p class="fine">不导入地址、密钥和授权。不会自动开始分享。原文件保持不变，回退程序版本不会撤销导入。</p>
    ${confirm && ready ? callout('confirm-source','已核对来源和排除名单','') : ''}
    ${reload}`;
  const dismiss = s.legacy === 'dismissed' ? button('cancel','取消导入','secondary') : button('dismiss','不再提示','secondary');
  return panel('核对导入内容',body,(!ready && s.legacy === 'dismissed' ? '' : dismiss) + (ready ? button('apply','确认导入','primary','archive') :
    button('finish-review','完成','primary')));
}
