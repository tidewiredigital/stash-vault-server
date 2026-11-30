// Activity: background tasks (imports, conversions, encryption), Send to Server jobs and recent backups.
// Optional features (downloads) add their own section through ext.js.
import { html, useState, useEffect, useStore, get, del, fmtAgo, cls } from './lib.js';
import { Icon } from './icons.js';
import { NavBar, GBtn, Spinner, Empty, toastErr, confirmBox } from './ui.js';
import { usePane } from './ctx.js';
import { activityFeed, FeedRow } from './overview.js';
import { ext, contributions } from './ext.js';

const JOB_STATUS = { done: ['green', 'Done'], failed: ['red', 'Failed'], cancelled: ['', 'Cancelled'], queued: ['accent', 'Waiting'], running: ['accent', 'Saving'] };

export function ActivityView({ active, isRoot }) {
  const nav = usePane();
  const extList = useStore(ext, (s) => s.list);
  const [o, setO] = useState(null);
  const [jobs, setJobs] = useState(null);
  const [tick, setTick] = useState(0);
  const load = () => {
    get('overview').then((x) => setO(x.activity)).catch(() => setO((v) => v || { tasks: [], jobs: [], batches: [] }));
    get('extract/jobs?limit=30').then(setJobs).catch(() => setJobs([]));
    setTick((t) => t + 1);
  };
  useEffect(() => { if (!active) return; load(); const t = setInterval(load, 2500); return () => clearInterval(t); }, [active]);
  const sections = contributions(extList, 'activitySection');
  const clears = contributions(extList, 'onClearActivity');

  const tasks = o ? activityFeed({ tasks: o.tasks }) : null;
  const backups = o ? activityFeed({ batches: o.batches, tasks: [] }) : null;
  const clear = async () => {
    if (!await confirmBox('Clear finished activity?', 'Running tasks keep going.', 'Clear')) return;
    try { await del('activity'); for (const f of clears) await f(); load(); } catch (e) { toastErr(e); }
  };

  return html`<div class="view">
    <div class="scroller pad narrowcol" tabindex="-1">
      ${sections.map((S) => html`<${S} nav=${nav} active=${active} tick=${tick} />`)}

      <section class="block" aria-labelledby="act-tasks">
        <h2 class="block-head" id="act-tasks">Background Tasks</h2>
        ${!tasks ? html`<${Spinner} />` : !tasks.length ? html`<p class="block-empty">No background tasks right now. Imports, video conversions and encryption show their progress here.</p>`
          : html`<ul class="feed boxed">${tasks.map((it) => html`<${FeedRow} key=${it.key} it=${it} />`)}</ul>`}
      </section>

      <section class="block" aria-labelledby="act-jobs">
        <h2 class="block-head" id="act-jobs">Send to Server</h2>
        ${!jobs ? html`<${Spinner} />` : !jobs.length ? html`<p class="block-empty">In the Stash app, share a web page to <b>Send to Server</b>: the server saves the photos and videos you pick, and the job shows up here.</p>`
          : html`<ul class="feed boxed">${jobs.map((j) => { const [tone, label] = JOB_STATUS[j.status] || ['', j.status]; return html`<li class="feed-row">
            <span class=${cls('feed-ico', j.status === 'failed' ? 'red' : 'teal')}><${Icon} n="send" /></span>
            <div class="feed-main">
              <div class="feed-title">${j.title || j.url}</div>
              <div class="feed-sub"><span class=${cls('tag', tone)}>${label}</span><span>${j.imported} saved${j.skipped ? `, ${j.skipped} skipped` : ''}${j.failed ? `, ${j.failed} failed` : ''}</span></div>
              ${j.errors?.length > 0 && html`<div class="feed-err">${j.errors.slice(0, 3).join(' · ')}</div>`}
            </div>
            <time class="feed-time">${fmtAgo(j.createdAt)}</time>
          </li>`; })}</ul>`}
      </section>

      <section class="block" aria-labelledby="act-add">
        <h2 class="block-head" id="act-add">Backups & Uploads <span class="muted">· last 30 days</span></h2>
        ${!backups ? html`<${Spinner} />` : !backups.length ? html`<${Empty} icon="cloud" title="Nothing added recently" text="Backups from your iPhone, uploads and imports appear here." />`
          : html`<ul class="feed boxed">${backups.map((it) => html`<${FeedRow} key=${it.key} it=${it} />`)}</ul>`}
      </section>
    </div>
    <div class="topfade" />
    <${NavBar} title="Activity" back=${!isRoot} onBack=${nav.pop} actions=${html`<${GBtn} label="Clear" onClick=${clear} />`} />
  </div>`;
}
