/**
 * 唱片机的单例状态机 —— 全站只有这一份，跨页面导航不重启。
 *
 * 为什么必须是单例：R14 要「在网站其他地方正在播放的音乐不会停止」。
 * 唯一能做到不留裂口的路径是 Astro 的 View Transitions ——
 * `<ClientRouter />` 把站变成 SPA，`transition:persist="jk"` 让 MiniPlayer 那棵
 * 子树（含 `<audio>`）在换页时被**原样搬进新文档**，音频流一帧都不断。
 * 存进度再续播那条路不行：声音会有可听见的裂口，那不叫「不会停止」。
 *
 * 于是有了两条硬约束：
 * ① 这个模块是 bundled module script，**全站只执行一次**。所有状态（队列、当前曲、
 *    播放方式、歌词、洗牌袋）活在 `mount()` 的闭包里，天然跨导航存活。
 * ② 视图分两种，寿命完全不同：
 *    - **mini**（悬浮窗）：被 persist，节点跨导航是同一个对象，所以只绑一次。
 *    - **stage**（`/music` 页那台大的）：每次导航都是**新节点**，必须在
 *      `astro:page-load` 重新接线。旧节点连同它上面的监听一起被丢弃，不会累积。
 *    所有 paint 都要同时喂这两个视图，且 stage 一律先判空 —— 别处的页面没有它。
 *
 * 别在 `astro:page-load` 里往 `window`/`document` 加监听：那会每导航一次累积一层。
 * 需要全局监听的（resize、page-load 本身）都留在模块顶层，只绑一次。
 */
import { TRACKS, parseLrc, segment, type LrcLine } from '../data/music';
import type { JukeTrack } from '../data/jukebox';

/** 点歌进来的曲目要靠这几个字段去取直链与歌词；本地那首《特别的人》没有 ref */
interface Ref {
  songId: string;
  urlId: string;
  lyricId: string;
  /** 取封面用的 id。上游偶有记录不带它，空串就一直用文字标签 */
  picId: string;
  source: string;
  sign: string;
  /** 曲库标注的完整时长，不能被播放器的实测时长覆盖。 */
  expectedDuration?: number;
}

interface Row {
  id: string;
  title: string;
  subtitle: string;
  /** 点歌进来的一开始是空的，等 /api/music/url 回来才填 */
  src: string;
  /**
   * 专辑封面。本地那首在 data/music.ts 里直接写死；点歌进来的一开始是空的，
   * 等 /api/music/pic 回来才填 —— 空串就是「用唱片原来的文字标签」。
   */
  cover: string;
  /** 0 表示未知（点歌的曲目没有预知时长），靠 durationchange 回填 */
  duration: number;
  /**
   * 歌词**存在状态里而不是 DOM 里**。R14 之前它只活在 `/music` 页的 `<ol>` 上，
   * SPA 导航会把那棵树整个换掉 —— 走一趟别的页面再回来，取过的歌词就没了。
   */
  lines: LrcLine[];
  ref?: Ref;
  /** 歌词只取一次，失败也不重试 —— 否则每次切回这首都要打一遍上游 */
  lyricDone?: boolean;
  /** 封面同理，只取一次 */
  picDone?: boolean;
}
/**
 * 播放方式。0 顺序（播到队尾停下）／1 列表循环／2 单曲循环／3 随机。
 * 默认 1 —— 这一档就是 R14 之前的既有行为，所以默认档不改变任何人已习惯的观感。
 * 存的是数字而不是名字：它要直接当 `data-m` 用，CSS 靠它决定露哪个图标。
 *
 * **这里只有档位 id，没有档位名字**（R46）：名字随语言变，住在 `i18n/*.ts` 的
 * `music.modes` 里，由视图从 `T().modes[…]` 取。这个数组留下来的用处是
 * `MODES.length` —— 取模换档与读回 localStorage 都靠它，加一档只改这一处。
 */
export const MODES = ['order', 'all', 'one', 'shuffle'] as const;

/* ==========================================================================
   界面文案（R46）

   这个模块跑在浏览器里，**拿不到当前页面的语言** —— 它是 bundled module，
   `import` 进来的是三种语言共用的一份代码。所以文案走 DOM：服务端在
   `MiniPlayer` 的根节点上挂一份 `data-jk-t`（JSON，只含运行期真用得到的那几条，
   投影函数是 `i18n/index.ts` 的 `clientStrings()`），这里读一次、缓存住。

   为什么注入点是 MiniPlayer：它在**每一页**都渲染，包括不走 BaseLayout 的那道门。
   唱盘台（/music）因此也读这一份，不另挂第二份 JSON。

   读不到时给一份英文兜底 —— 那只会发生在「MiniPlayer 没渲染」这种不该出现的情形，
   兜底的用处是不让界面上出现 `undefined`，不是第二份词条表。
   ========================================================================== */

interface Strings {
  play: string;
  pause: string;
  collapse: string;
  expand: string;
  modes: readonly string[];
  modeLabel: string;
  lyricsLoading: string;
  lyricsNone: string;
  juke: {
    idle: string;
    needKeyword: string;
    loading: string;
    none: string;
    found: string;
    offline: string;
    unavailable: string;
    partial: string;
    fetching: string;
    quoted: string;
    chartFallback: string;
    requested: string;
    failed: string;
  };
}

const FALLBACK: Strings = {
  play: 'Play',
  pause: 'Pause',
  collapse: 'Collapse the player',
  expand: 'Expand the player',
  modes: ['In order', 'Repeat all', 'Repeat one', 'Shuffle'],
  modeLabel: 'Playback mode: {mode}',
  lyricsLoading: '(fetching the words…)',
  lyricsNone: '(no words for this one)',
  juke: {
    idle: '',
    needKeyword: 'Search for what?',
    loading: 'Fetching {what}…',
    none: '{what}: nothing came back.',
    found: '{what}: {n} tracks. Tap one to queue it, or play them all.',
    offline: 'No connection. Try again in a moment',
    unavailable: 'This one is unavailable right now. Try another',
    partial: 'Upstream only has a clip of this one',
    fetching: 'Fetching “{title}”…',
    quoted: '“{kw}”',
    chartFallback: 'chart',
    requested: 'requested',
    failed: 'Nothing came back',
  },
};

let strings: Strings | null = null;

/** 当前语言那份文案。第一次调用时读 DOM，之后走缓存 */
export function T(): Strings {
  if (strings) return strings;
  const raw = document.querySelector<HTMLElement>('[data-jk-t]')?.dataset.jkT;
  if (raw) {
    try {
      strings = JSON.parse(raw) as Strings;
      return strings;
    } catch {
      /* 挂上去的不是合法 JSON —— 不该发生，真发生了也不能让播放器崩 */
    }
  }
  strings = FALLBACK;
  return strings;
}

/** 一个模板串填一个坑。`T().juke.loading` 那几条带 `{xxx}` 的都走这里 */
export const fill1 = (tpl: string, key: string, value: string) =>
  tpl.replace(`{${key}}`, value);

/**
 * 一个视图要实现的回调，**全部可选** —— 悬浮窗只关心前三个。
 * 单例不认识任何 DOM（除了那一个 `<audio>`），所有节点都归视图自己管。
 *
 * - `sync` 静态的那些变了：曲目、队列、播放态、模式、音量。视图自己从下面的
 *   读取函数重新取值，参数刻意不带 —— 带了就得为每种变化各开一个回调。
 * - `tick` 播放中每帧一次（rAF 在单例里，全站只有一份）。
 * - `lyric` 当前行下标 `k`（-1 = 还在前奏）与行内进度 `p`（0–1）。
 *   `changed` 为真表示换行了，视图这时才需要动 DOM 与滚动位置。
 */
export interface View {
  sync?(): void;
  tick?(): void;
  lyric?(k: number, p: number, changed: boolean): void;
  /** 点歌往队尾加了一首 */
  added?(i: number): void;
  /**
   * 搜索／榜单结果换了。刻意不复用 `sync` —— 那会让舞台白白重建队列与词表，
   * 而结果列表只有点歌台那一处在看。
   */
  res?(): void;
  /** 点歌台那一行状态字。空字符串是「清掉」 */
  say?(msg: string): void;
}

/**
 * 逐段淡化的一行 —— 舞台与悬浮窗各持一个。
 *
 * 为什么按段拆而不在整行上铺一道渐变：background 的渐变按元素**盒子**的宽度铺，
 * 一行折成两个行盒时两个盒子共用同一道，第二行会跟着第一行同步点亮（第 18 轮报的
 * 「第二行跟着第一行滚动」就是这个）。切成一个个独立的 inline 盒子之后，
 * 每段自己一道渐变，与折不折行无关。
 *
 * 拉丁词不拆到字母（见 data/music.ts 的 segment），否则窄屏会在字母之间折行。
 */
export class WordRun {
  private host: HTMLElement | null = null;
  /** 这一行的原文：离开时要拿它把逐段 <span> 折回一个纯文本节点 */
  private raw = '';
  private words: HTMLElement[] = [];
  /**
   * 第二份（R36）。只有状态栏那份歌词要它 —— 跑马灯必须首尾相接，
   * 所以同一行文字并排放两份，滚过一份的宽度时视觉上正好接上。
   * 舞台那份歌词 `twin` 传 false，行为与从前一个字都不差。
   */
  private twin: HTMLElement[] = [];
  private at = -1;

  /**
   * 接管一行。同一个元素同一段文字不重复拆 —— resize 后重挂也不会闪。
   * `twin` 为真时拆两份，各自包在一个 `.jk-seg` 里（跑马灯要量「一份的宽度」）。
   */
  mount(el: HTMLElement, text: string, twin = false) {
    if (this.host === el && this.raw === text) return;
    this.unmount();
    this.host = el;
    this.raw = text;

    const cut = () =>
      segment(text).map((s) => {
        const w = document.createElement('span');
        w.className = 'jk-w';
        // 上游歌词是数据，一个字都不进 innerHTML
        w.textContent = s;
        return w;
      });

    this.words = cut();
    this.twin = twin ? cut() : [];
    this.at = -1;
    el.textContent = '';

    if (twin) {
      const seg = (kids: HTMLElement[], dup: boolean) => {
        const box = document.createElement('span');
        box.className = 'jk-seg';
        // 第二份是纯视觉补位，读屏不该念两遍
        if (dup) box.setAttribute('aria-hidden', 'true');
        box.append(...kids);
        return box;
      };
      el.append(seg(this.words, false), seg(this.twin, true));
    } else {
      el.append(...this.words);
    }

    el.classList.add('is-on');
  }

  /**
   * 交还这一行：撤掉高亮，把逐段 <span> 折回纯文本。
   * 必须还原 —— 不还原的话这一行会一直挂着上次唱到哪儿的 is-on／is-at，
   * 而且行里堆着几十个只在当前行有意义的节点。
   */
  unmount() {
    const el = this.host;
    if (!el) return;
    el.classList.remove('is-on');
    el.textContent = this.raw;
    this.host = null;
    this.raw = '';
    this.words = [];
    this.twin = [];
    this.at = -1;
  }

  /**
   * 把整行的进度 p（0–1）画到段上：已唱的整段亮、未唱的整段暗、
   * 正在唱的那一段内部再走一道渐变（写它自己的 `--p`）。
   * 每帧只改 color 与 background-image，两个都不参与布局，所以不重排。
   * 跨段时把整行的 class 刷一遍（一行几十段、一秒最多跨几次），比维护增量便宜，
   * 而且往回拖进度条时也自然对齐，不会留下已亮的段。
   */
  paint(p: number) {
    const n = this.words.length;
    if (!n) return;
    const at = Math.min(n - 1, Math.floor(p * n));
    if (at !== this.at) {
      const mark = (ws: HTMLElement[]) =>
        ws.forEach((w, i) => {
          w.classList.toggle('is-on', i < at);
          w.classList.toggle('is-at', i === at);
        });
      mark(this.words);
      // 第二份必须同步，否则跑马灯滚到它时高亮会冻在上一次的位置
      if (this.twin.length) mark(this.twin);
      this.at = at;
    }
    // 段内进度：整行的 p 落在这一段里的那一小截
    const inner = (p * n - at) * 100 + '%';
    this.words[at].style.setProperty('--p', inner);
    if (this.twin.length) this.twin[at].style.setProperty('--p', inner);
  }
}
/* ==========================================================================
   状态。全部是模块级变量 —— 这个模块全站只执行一次，所以它们天然跨导航存活。
   ========================================================================== */

/**
 * 队列。开头是 data/music.ts 里那首本地曲目，点歌只往**尾部**追加、
 * 永不删除也永不重排 —— 视图靠这条不变量把下标当稳定 key 用。
 */
const tracks: Row[] = TRACKS.map((t) => ({
  id: t.id,
  title: t.title,
  subtitle: t.subtitle,
  src: t.src,
  cover: t.cover,
  duration: t.duration,
  lines: parseLrc(t.lrc),
}));

/** `<audio>` 实体在 MiniPlayer 里（被 transition:persist 保住），这里只持引用 */
let au: HTMLAudioElement | null = null;
let idx = 0;
let mode = 1;
let vol = 0.8;
/** 播过一次之后悬浮窗才出现 —— 没听过歌的人不该被塞一个空播放器 */
let ever = false;

/** 洗牌袋（打乱的下标数组 + 指针）。每次 Math.random() 会连着抽到同一首 */
let bag: number[] = [];
let bagAt = 0;

/** 每次选歌独立持有播放意图和恢复位置，跨页保留，切歌即失效。 */
interface Playback {
  via: 'outer' | 'relay' | 'official';
  play: boolean;
  resume: number;
  resolving: boolean;
  preview?: boolean;
  issue: 'partial' | 'unavailable' | null;
}
let remote: Playback | null = null;
let stallTimer: ReturnType<typeof setTimeout> | undefined;
/** 当前展示的搜索／榜单结果。视图按钮上只放下标，对象留在这里 */
let found: JukeTrack[] = [];
/** 点歌台那一行状态字。存着是为了 /music 重新挂载时能回填 */
/* 初值留空串：真正的那句「挑个歌单，或者搜一下」由服务端渲染进 `[data-msg]`
   的文本里（三种语言各一份），这里空着就不会在接线那一刻把它覆盖掉。 */
let msg = '';

let raf = 0;
/** 当前歌词行。-1 = 还在前奏；-2 是 relayout() 用来强制下一次广播算「换行」的哨兵 */
let onIdx = -1;

const views = new Set<View>();

/* ==========================================================================
   读取口。视图只能读，写一律走下面的动作函数 —— 状态只有一个改写入口。
   ========================================================================== */

export const list = () => tracks;
export const at = () => idx;
export const now = () => tracks[idx];
export const getMode = () => mode;
export const getVol = () => vol;
export const hits = () => found;
export const message = () => msg;
export const everPlayed = () => ever;
export const playbackIssue = () => remote?.issue ?? null;
export const playing = () => remote?.resolving ? remote.play : !!au && !au.paused;
export const time = () => remote?.resume || au?.currentTime || 0;
/** 时长以配置值优先：点歌的曲目没有预知时长，才让 <audio> 说话 */
export const dur = () => tracks[idx].duration || tracks[idx].ref?.expectedDuration || au?.duration || 0;
export const lineAt = (k: number) => tracks[idx].lines[k]?.text ?? '';
/** 当前曲目的封面路径／URL。空串 = 退回文字标签 */
export const coverOf = () => tracks[idx].cover;
/* ==========================================================================
   广播
   ========================================================================== */

function syncAll() {
  for (const v of views) v.sync?.();
}

/** 算当前行与行内进度，只在换行时把 changed 置真 */
function emitLyric() {
  const lines = tracks[idx].lines;
  const t = time();

  let k = -1;
  for (const [n, ln] of lines.entries()) {
    if (ln.time <= t + 0.06) k = n;
    else break;
  }

  const changed = k !== onIdx;
  onIdx = k;

  let p = 0;
  if (k >= 0) {
    /* 逐字淡化：LRC 只有行级时间戳，所以按「这一行从 t[k] 到 t[k+1]」线性插值。
       最后一行没有下一行，用总时长收尾；连总时长也不知道时给 4 秒兜底，
       免得 span<=0 让最后一行永远停在 0%。 */
    const from = lines[k].time;
    const end = lines[k + 1]?.time ?? (dur() || from + 4);
    const span = end - from;
    p = span > 0 ? Math.min(1, Math.max(0, (t - from) / span)) : 1;
  }

  for (const v of views) v.lyric?.(k, p, changed);
}

/**
 * 手动画一帧。rAF 只在播放时转，所以暂停态下的跳播（点歌词行、拖进度条、换曲）
 * 都得自己叫一次，否则要等下次播放才看到跳过去了。
 */
export function pulse() {
  for (const v of views) v.tick?.();
  emitLyric();
}

function tick() {
  if (!au || au.paused) {
    raf = 0;
    return;
  }
  for (const v of views) v.tick?.();
  // timeupdate 只有 4Hz，歌词会慢半拍，所以播放中走 rAF；暂停即停，不空转
  emitLyric();
  raf = requestAnimationFrame(tick);
}

/**
 * 视口变了：居中偏移与折行都要重算。把 onIdx 推到一个不可能的值，
 * 强制下一次广播认为「行变了」，视图于是重新拆段、重新对齐。
 */
export function relayout() {
  onIdx = -2;
  pulse();
}
/* ==========================================================================
   动作。视图只调这些，不直接碰 <audio>
   ========================================================================== */

function save(key: string, val: string) {
  try {
    localStorage.setItem(key, val);
  } catch {
    /* 隐私模式下 localStorage 不可写：记不住而已，不该让播放器挂掉 */
  }
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function reshuffle(exclude: number) {
  bag = tracks.map((_, i) => i);
  // Fisher-Yates
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  // 新一轮的头一首别正好是刚播完的那首，否则两轮交界处会连着响两遍同一首
  if (bag.length > 1 && bag[0] === exclude) [bag[0], bag[1]] = [bag[1], bag[0]];
  bagAt = 0;
}

function nextRandom(): number {
  // 长度不等说明点歌又加进来了。不重洗的话新加的那几首这一轮永远抽不到
  if (bagAt >= bag.length || bag.length !== tracks.length) reshuffle(idx);
  return bag[bagAt++];
}

export function load(i: number, play: boolean, resume = 0) {
  if (!au) return;
  clearTimeout(stallTimer);
  idx = (i + tracks.length) % tracks.length;
  const t = tracks[idx];
  const r = t.ref;
  remote = r ? { via: 'outer', play, resume, resolving: false, issue: null } : null;
  // 远端录音要先核对是否提前结束，不能让浏览器直接把片段循环起来。
  au.loop = mode === 2 && !r;
  if (r) {
    void loadLyric(idx);
    void loadPic(idx);
    t.duration = 0;
    // 由访客浏览器请求公开外链，避免把机房出口能否取到地址当作播放结果。
    t.src = r.source === 'netease' && /^[1-9]\d{0,19}$/.test(r.songId)
      ? 'https://music.163.com/song/media/outer/url?id=' + r.songId : '';
  }
  if (!play) au.pause();
  if (t.src) {
    if (r || au.getAttribute('src') !== t.src) au.setAttribute('src', t.src);
    if (play) startAudio();
  } else {
    au.pause();
    au.removeAttribute('src');
    au.load();
    void recover();
  }
  onIdx = -1;
  syncAll();
  pulse();
}

export function toggle() {
  if (!au) return;
  if (remote?.issue === 'unavailable') return load(idx, true, remote.resume);
  if (remote) remote.play = !playing();
  if (remote?.resolving) return syncAll();
  if (au.paused) startAudio();
  else au.pause();
}

export const prev = () => load(idx - 1, playing());
export const next = () => load(mode === 3 ? nextRandom() : idx + 1, playing());

export function seekTo(t: number) {
  if (!au) return;
  if (remote && (remote.resolving || !au.readyState)) remote.resume = t;
  else au.currentTime = t;
  if (au.paused) pulse();
}

export function cycleMode() {
  mode = (mode + 1) % MODES.length;
  if (au) au.loop = mode === 2 && !remote;
  save('music:mode', String(mode));
  syncAll();
}

export function setVol(v: number) {
  vol = Math.min(1, Math.max(0, v));
  if (au) au.volume = vol;
  save('music:vol', String(vol));
  syncAll();
}
/* ==========================================================================
   点歌台。打的是自己的 Worker（src/worker.ts），不是上游
   ========================================================================== */

const txt = (v: unknown) => (typeof v === 'string' ? v : '');

/** 只写一处状态。空字符串就是清掉 */
function say(s: string) {
  msg = s;
  for (const v of views) v.say?.(s);
}

/**
 * 打自己的 Worker。抛出的 Error.message 一律是能直接显示给人看的一句中文 ——
 * Worker 的错误体就是 `{error:"…"}`，那些话都是我自己写的，可以原样转出来。
 */
async function api(path: string, params: Record<string, string>, signal?: AbortSignal) {
  const u = new URL('/api/music/' + path, location.origin);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);

  let res: Response;
  try {
    // `cache: 'no-store'` —— 前端一律不吃 HTTP 缓存。Worker 给 list/search 的响应
    // 带着 `max-age=300`，那条头对浏览器同样生效：不关掉的话「改了歌单刷新看不到变化」
    // 会多出第二层原因（R23 报的就是这个，另一层在 Worker 的 caches.default）。
    // 命中与否从此只由边缘那 5 分钟决定，一处可控。
    res = await fetch(u, { headers: { accept: 'application/json' }, cache: 'no-store', signal });
  } catch {
    throw new Error(T().juke.offline);
  }

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) throw new Error(txt(data?.error) || `${T().juke.failed}（${res.status}）`);
  if (!data) throw new Error(T().juke.failed);
  return data;
}

function startAudio() {
  if (!au) return;
  const current = remote;
  const src = now().src;
  void au.play().catch((error) => {
    // 换歌、主动暂停、浏览器要求再次点击都不意味着音源坏了。
    if (!current || current !== remote || now().src !== src || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') {
      current.play = false;
      syncAll();
    } else void recover();
  });
  watchProgress();
}

/** stalled 也可能只表示缓冲区已足够。只有播放位置真停住才换源。 */
function watchProgress() {
  clearTimeout(stallTimer);
  if (!au || !remote?.play || remote.resolving || au.paused) return;
  const position = au.currentTime;
  stallTimer = setTimeout(() => {
    if (!au || au.paused || au.ended) return;
    if (au.currentTime === position) void recover();
    else watchProgress();
  }, 10000);
}

/** 只尝试同一歌曲的剩余来源。可播放的片段保留在原音频元素上，等查询结果。 */
async function recover(clip = false) {
  const state = remote;
  const t = now();
  const r = t.ref;
  if (!au || !state || !r || state.resolving || state.issue === 'unavailable') return;
  clearTimeout(stallTimer);
  state.resolving = true;
  state.resume = time();
  au.pause();
  syncAll();
  if (state.via !== 'official') {
    try {
      const data = await api('url', {
        id: r.urlId, source: r.source, sign: r.sign,
        ...(state.via === 'relay' ? { via: 'official' } : {}),
      }, AbortSignal.timeout(12000));
      if (remote !== state) return;
      const link = txt(data.url);
      const preview = !!(data.short || data.preview);
      if (link.startsWith('https://') && link !== t.src && !(clip && preview)) {
        state.via = data.via === 'relay' ? 'relay' : 'official';
        state.resolving = false;
        state.preview = preview;
        state.issue = preview ? 'partial' : null;
        t.src = link;
        t.duration = 0;
        au.setAttribute('src', link);
        if (state.play) startAudio();
        syncAll();
        return;
      }
    } catch {
      if (remote !== state) return;
    }
  }
  state.resolving = false;
  if (clip && !au.error && state.resume < au.duration) {
    state.issue = 'partial';
    state.resume = 0;
    if (state.play) startAudio();
  } else {
    state.issue = 'unavailable';
    state.play = false;
  }
  syncAll();
  pulse();
}

function tooShort(seconds: number) {
  const expected = now().ref?.expectedDuration;
  return !!expected && seconds > 0 && seconds < expected - Math.max(4, expected * 0.02);
}

function checkLength() {
  // durationchange 在载入早期可能只是流式 MP3 的估算值。
  if (!au || !remote || remote.resolving || remote.preview || au.readyState < 3) return;
  if (remote.issue === 'partial' && Number.isFinite(au.duration) && !tooShort(au.duration)) {
    remote.issue = null;
    syncAll();
  } else if (!remote.issue && tooShort(au.duration)) void recover(true);
}

function resumeAudio() {
  if (!au || !remote?.resume || remote.resolving) return;
  if (remote.resume >= au.duration) {
    void recover();
    return;
  }
  au.currentTime = remote.resume;
  remote.resume = 0;
  pulse();
}

/**
 * 歌词。取过就不再取 —— 失败也算取过，否则每次切回这首都要打一遍上游。
 * 取回来的行进的是 `tracks[i].lines`（状态），不是某个页面的 DOM：
 * R14 之前它只活在 /music 那棵树上，走一趟别的页面再回来就没了。
 */
async function loadLyric(i: number) {
  const t = tracks[i];
  if (!t.ref || t.lyricDone) return;
  t.lyricDone = true;

  try {
    const data = await api('lyric', {
      // song 漏了就永远只拿到「签名错误！」，见 data/jukebox.ts 顶部的坑 1
      id: t.ref.lyricId,
      source: t.ref.source,
      song: t.ref.songId,
      sign: t.ref.sign,
    });
    t.lines = parseLrc(txt(data.lyric));
  } catch {
    /* 没歌词只是不显示歌词，不影响听 */
  }

  if (i === idx) {
    onIdx = -1;
    syncAll();
    pulse();
  }
}
/**
 * 封面。**只在真的要播这一首时才取**，与 `url` 端点同一条既定原则 ——
 * 列表接口一个字不改，一屏 30 条搜索结果不会变成 30 次上游往返（列表里也没有封面位）。
 * 取过就不再取，取不到就一直用唱片原来的文字标签。
 */
async function loadPic(i: number) {
  const t = tracks[i];
  if (!t.ref?.picId || t.picDone) return;
  t.picDone = true;

  try {
    const data = await api('pic', {
      // song 漏了同样只会拿到「签名错误！」，见 data/jukebox.ts 顶部的坑 1
      id: t.ref.picId,
      source: t.ref.source,
      song: t.ref.songId,
      sign: t.ref.sign,
    });
    if (!t.ref.expectedDuration && typeof data.expectedDuration === 'number') {
      t.ref.expectedDuration = data.expectedDuration;
      if (i === idx) checkLength();
    }
    const url = txt(data.url);
    // Worker 已经校验过前缀，这里再确认一次 —— 这个值下一步就进 img.src
    if (!url.startsWith('https://')) return;
    t.cover = url;
    if (i === idx) syncAll();
  } catch {
    /* 没封面只是不换标签，不影响听 */
  }
}

/**
 * 纯入队，不广播。返回它在队列里的下标 —— 已经在队列里的就是原下标（不加重复行）。
 * 拆出来是给 addAll() 用的：整张歌单入队时不能一首一广播。
 */
function push(j: JukeTrack): number {
  if (j.source === 'netease') {
    const local = TRACKS.findIndex(t => t.neteaseId === j.songId);
    if (local >= 0) return local;
  }
  const had = tracks.findIndex((t) => t.ref?.songId === j.songId);
  if (had >= 0) return had;

  const i = tracks.length;
  tracks.push({
    id: 'juke-' + j.songId,
    title: j.title,
    subtitle: [j.artist, j.album].filter(Boolean).join(' · ') || T().juke.requested,
    src: '',
    cover: '',
    duration: 0,
    lines: [],
    ref: {
      songId: j.songId,
      urlId: j.urlId,
      lyricId: j.lyricId,
      // 过一层 txt()：边缘缓存里可能还躺着 picId 上线前的列表响应（TTL 5 分钟），
      // 那些记录没有这个字段
      picId: txt(j.picId),
      source: j.source,
      sign: j.sign,
      expectedDuration: j.expectedDuration,
    },
  });
  return i;
}

/**
 * 点一首 = 往队列尾部加一项，返回它落在队列里的下标。
 * 只动状态，DOM 由视图在 `added` 里自己接 —— 悬浮窗根本不需要接。
 */
export function add(j: JukeTrack): number {
  const was = tracks.length;
  const i = push(j);
  // 命中去重时下标会小于原长度，那就没有新行要建，也不必广播
  if (i === was) for (const v of views) v.added?.(i);
  return i;
}

/**
 * 一键入队：把当前这批结果整个追加到队列尾，返回第一首的下标（没结果给 -1）。
 *
 * **不清空已有队列** —— 本地那首曲目和之前点的歌都留着，`push()` 本身去重，
 * 所以重复点两次不会长出两份。
 *
 * 全程只广播一次 `sync`，不走 `added`：「沉麟推荐」有 324 首，一首一广播就是 324 次
 * DOM append；而视图的 `sync()` 里有「行数与队列长度不一致就整块重铺」那一条，
 * 一次重铺正好接住整批。
 */
export function addAll(): number {
  if (!found.length) return -1;

  let first = -1;
  for (const j of found) {
    const i = push(j);
    if (first < 0) first = i;
  }

  syncAll();
  return first;
}

/** 取一批结果。`what` 只用来拼提示语 */
export async function ask(
  what: string,
  path: 'list' | 'search',
  params: Record<string, string>,
) {
  say(fill1(T().juke.loading, 'what', what));
  try {
    const data = await api(path, params);
    found = Array.isArray(data.items) ? (data.items as JukeTrack[]) : [];
    for (const v of views) v.res?.();
    say(
      found.length
        ? fill1(fill1(T().juke.found, 'what', what), 'n', String(found.length))
        : fill1(T().juke.none, 'what', what),
    );
  } catch (e) {
    found = [];
    for (const v of views) v.res?.();
    say(e instanceof Error ? e.message : T().juke.failed);
  }
}

/* ==========================================================================
   接线。init 只跑一次，视图来来去去
   ========================================================================== */

/**
 * 时长回填。**必须听 `durationchange` 而不是 `loadedmetadata`**：
 * 流式 MP3 没有 XING/VBRI 头时，`loadedmetadata` 那一刻的 `au.duration`
 * 是浏览器按已下载部分外推的估算值（常见就是几十秒），随着数据到达会被
 * 多次修正 —— 只读一次就把时长钉死在 0:30，进度条也只能拖到 30 秒，
 * 看起来完全像「这首歌只有半分钟」（踩过，R14 就是这么误判成版权限制的）。
 *
 * 本地那首以 data/music.ts 的配置值为准（音频一个字节没下载时列表就要显示时长），
 * 所以只有点歌进来的（有 ref）才让 <audio> 说话。差值门限 1 秒：避开每次修正都重画。
 */
function syncDuration() {
  const t = tracks[idx];
  if (!au || !t.ref || !Number.isFinite(au.duration) || au.duration <= 0) return;
  if (Math.abs((t.duration || 0) - au.duration) < 1) return;
  t.duration = au.duration;
  syncAll();
}
/** 只有确认到达曲尾，或者已经标明是试听，才按播放模式切歌。 */
function onEnded() {
  clearTimeout(stallTimer);
  if (!au || !au.ended || remote?.resolving) return;
  if (remote && !remote.issue && tooShort(au.currentTime)) {
    void recover();
    return;
  }
  if (mode === 2) {
    au.currentTime = 0;
    startAudio();
    return;
  }
  if (mode === 0 && idx >= tracks.length - 1) {
    syncAll();
    pulse();
    return;
  }
  // 列表循环靠 load() 里的取模回到第一首
  load(mode === 3 ? nextRandom() : idx + 1, true);
}

/**
 * 接上那一个 `<audio>`。由 MiniPlayer 的脚本在模块顶层调 ——
 * 那段脚本也是 bundled module，全站只执行一次，所以这里实际只跑一次。
 *
 * 仍然写成「换了元素才重接」而不是 `if (au) return`：万一 persist 没配对上
 * （名字打错、某个页面漏了 MiniPlayer），`au` 会指着一个已被丢弃的节点，
 * 播放键从此全部失灵且毫无线索。重接的代价只是几个监听。
 */
export function init(el: HTMLAudioElement) {
  if (au === el) return;
  const first = !au;
  au = el;

  if (first) {
    /* 把上次的偏好读回来。**必须先判 `!== null`**：`Number(null) === 0`，
       而 0 既是合法音量又是「顺序」档 —— 直接 Number() 会把「没存过」
       当成静音 + 顺序播放（踩过两次）。 */
    const m = read('music:mode');
    if (m !== null && Number.isFinite(Number(m))) {
      mode = Math.min(MODES.length - 1, Math.max(0, Math.trunc(Number(m))));
    }
    const v = read('music:vol');
    if (v !== null && Number.isFinite(Number(v))) {
      vol = Math.min(1, Math.max(0, Number(v)));
    }
  }

  el.volume = vol;
  el.loop = mode === 2;

  el.addEventListener('play', () => {
    // 播过一次悬浮窗才出现，所以这里要广播
    ever = true;
    syncAll();
    // rAF 只在播放时转；raf 非 0 说明上一轮还没停，别开第二条
    if (!raf) raf = requestAnimationFrame(tick);
  });
  el.addEventListener('pause', () => {
    if (el.paused) clearTimeout(stallTimer);
    syncAll();
  });
  el.addEventListener('loadedmetadata', resumeAudio);
  el.addEventListener('durationchange', () => { syncDuration(); checkLength(); });
  el.addEventListener('canplay', checkLength);
  el.addEventListener('error', () => { if (el.error) void recover(); });
  el.addEventListener('waiting', watchProgress);
  el.addEventListener('stalled', watchProgress);
  el.addEventListener('ended', onEnded);

  // 把第一首接上（`preload="none"`，这一步不会下载任何音频数据）
  load(idx, false);
}

/**
 * 视图上线。挂上就喂一次全量 —— 舞台每次 SPA 导航都是新节点，正要靠这一次把队列、
 * 词表、结果列表全部填满；悬浮窗也要借这次广播重新判断自己该不该露脸。
 *
 * 末尾用 `relayout()` 而不是 `pulse()`：`onIdx` 没变时广播出去的 `changed` 是假的，
 * 新视图于是不会去拆当前那一行，接下来整首歌都不会有逐字效果（换到下一行才恢复）。
 */
export function attach(v: View) {
  views.add(v);
  v.res?.();
  v.say?.(msg);
  syncAll();
  relayout();
}

/** 视图下线（SPA 导航把它那棵树换掉了）。舞台走了，悬浮窗要重新出现 */
export function detach(v: View) {
  views.delete(v);
  syncAll();
}

/* 视口变了：居中偏移与折行都要重算。这个监听**留在模块顶层**——
   放进 astro:page-load 会每导航一次累积一层。 */
window.addEventListener('resize', relayout);
