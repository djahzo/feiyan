import axios from 'axios';

const LIVE_BASE = 'https://api.live.bilibili.com';

const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Referer: 'https://live.bilibili.com/',
  Accept: 'application/json',
};

export type BiliGuardMember = {
  uid: string;
  name: string;
  guardLevel: number;
  faceUrl: string | null;
  /** 榜单 accompany：累计实际付费在舰天数（中断期不计）；缺失为 null */
  accompanyDays: number | null;
};

function parseGuardRow(row: unknown): BiliGuardMember | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const uinfo = r.uinfo as Record<string, unknown> | undefined;
  if (!uinfo) return null;
  const uidNum = Number(uinfo.uid);
  if (!Number.isFinite(uidNum) || uidNum <= 0) return null;
  const uid = String(Math.trunc(uidNum));
  const base = uinfo.base as Record<string, unknown> | undefined;
  const rawName = base?.name != null ? String(base.name).trim() : '';
  const name = rawName || uid;
  const rawFace = base?.face != null ? String(base.face).trim() : '';
  let faceUrl: string | null = null;
  if (rawFace) {
    // B 站偶发返回 http:// 头像地址；HTTPS 页面加载 http 图片会触发混合内容（浏览器显示不安全）
    if (/^https?:\/\//i.test(rawFace)) faceUrl = rawFace.replace(/^http:\/\//i, 'https://');
    else if (rawFace.startsWith('//')) faceUrl = `https:${rawFace}`;
  }
  const medal = uinfo.medal as Record<string, unknown> | undefined;
  const guard = uinfo.guard as Record<string, unknown> | undefined;
  let gl = Number(medal?.guard_level ?? guard?.level ?? 0);
  if (!Number.isFinite(gl)) gl = 0;
  // 榜单偶发缺字段：可能返回 null / 空串。Number(null) 和 Number('') 都是 0，
  // 不能直接 Number()，否则缺失会被当成真实的 0 天写进库
  const rawAcc = r.accompany;
  let accompanyDays: number | null = null;
  if (typeof rawAcc === 'number' && Number.isFinite(rawAcc) && rawAcc >= 0) {
    accompanyDays = Math.trunc(rawAcc);
  } else if (typeof rawAcc === 'string' && rawAcc.trim() !== '') {
    const acc = Number(rawAcc);
    if (Number.isFinite(acc) && acc >= 0) accompanyDays = Math.trunc(acc);
  }
  return { uid, name, guardLevel: gl, faceUrl, accompanyDays };
}

/**
 * 榜单缓存：减少服务器 IP 直连 B 站的次数，避免被风控屏蔽。
 * - 普通读取（后台页面轮询）在 CACHE_TTL_MS 内复用上次结果；
 * - 同一时刻多个请求只发一轮 B 站请求，其余等待同一个 Promise；
 * - B 站报错后进入 ERROR_COOLDOWN_MS 冷却期，期间不再请求，有旧数据就返回旧数据；
 * - 手动同步（force）也至少间隔 FORCE_MIN_GAP_MS，防止连点。
 * 挂在 globalThis 上，开发环境热重载后不丢失。
 */
const CACHE_TTL_MS = 5 * 60 * 1000;
const FORCE_MIN_GAP_MS = 30 * 1000;
const ERROR_COOLDOWN_MS = 2 * 60 * 1000;

type GuardCacheState = {
  key: string;
  members: BiliGuardMember[] | null;
  fetchedAt: number;
  inflight: Promise<BiliGuardMember[]> | null;
  errorAt: number;
  errorMessage: string | null;
};

declare global {
  // eslint-disable-next-line no-var
  var __feiyan_guard_cache: GuardCacheState | undefined;
}

function guardCacheState(key: string): GuardCacheState {
  const s = globalThis.__feiyan_guard_cache;
  if (s && s.key === key) return s;
  const fresh: GuardCacheState = { key, members: null, fetchedAt: 0, inflight: null, errorAt: 0, errorMessage: null };
  globalThis.__feiyan_guard_cache = fresh;
  return fresh;
}

/**
 * 带缓存的大航海总榜。所有业务代码都应走这里，不要直接调 fetchGuardTabTotalMembers。
 * @param force 手动同步时传 true：跳过 5 分钟缓存拉最新数据（仍受 30 秒最小间隔和报错冷却限制）
 */
export async function getGuardTabTotalMembersCached(
  roomId: number,
  ruid: string,
  { force = false }: { force?: boolean } = {},
): Promise<BiliGuardMember[]> {
  const state = guardCacheState(`${roomId}:${ruid.trim()}`);
  const now = Date.now();

  if (state.inflight) return state.inflight;

  const age = now - state.fetchedAt;
  if (state.members && age < (force ? FORCE_MIN_GAP_MS : CACHE_TTL_MS)) return state.members;

  if (now - state.errorAt < ERROR_COOLDOWN_MS) {
    // 普通读取：冷却期内有旧数据就用旧数据
    if (state.members && !force) return state.members;
    const waitSec = Math.ceil((ERROR_COOLDOWN_MS - (now - state.errorAt)) / 1000);
    throw new Error(`B站接口刚刚报错（${state.errorMessage ?? '未知错误'}），为避免被风控，请 ${waitSec} 秒后再试`);
  }

  const p = fetchGuardTabTotalMembers(roomId, ruid)
    .then(members => {
      state.members = members;
      state.fetchedAt = Date.now();
      state.errorAt = 0;
      state.errorMessage = null;
      return members;
    })
    .catch((e: unknown) => {
      state.errorAt = Date.now();
      state.errorMessage = e instanceof Error ? e.message : String(e);
      // 普通读取失败时退回旧数据，页面不至于整块报错
      if (state.members && !force) return state.members;
      throw e;
    })
    .finally(() => {
      state.inflight = null;
    });
  state.inflight = p;
  return p;
}

/** 拉取直播间大航海总榜（typ=5），合并 top3 + list 并翻页；请求间带短延迟降低风控概率 */
export async function fetchGuardTabTotalMembers(roomId: number, ruid: string): Promise<BiliGuardMember[]> {
  if (!Number.isFinite(roomId) || roomId <= 0) throw new Error('无效的直播间 room_id');
  const r = ruid.trim();
  if (!r) throw new Error('无效的 ruid');

  const pageSize = 30;
  const collected = new Map<string, BiliGuardMember>();
  let totalPages = 1;

  for (let page = 1; page <= totalPages; page++) {
    const { data } = await axios.get(`${LIVE_BASE}/xlive/app-room/v2/guardTab/topListNew`, {
      params: { roomid: roomId, ruid: r, page, page_size: pageSize, typ: 5 },
      headers,
      timeout: 20000,
    });

    if (data?.code !== 0) {
      const msg = typeof data?.message === 'string' ? data.message : `B站接口 code=${data?.code ?? '?'}`;
      throw new Error(msg);
    }

    const d = data.data ?? {};
    if (page === 1) {
      const info = d.info as Record<string, unknown> | undefined;
      const tp = Number(info?.page ?? info?.PAGE ?? 1);
      totalPages = Math.min(Math.max(Number.isFinite(tp) ? Math.trunc(tp) : 1, 1), 500);
    }

    const top3 = Array.isArray(d.top3) ? d.top3 : [];
    const list = Array.isArray(d.list) ? d.list : [];
    const rows = page === 1 ? [...top3, ...list] : list;

    for (const row of rows) {
      const m = parseGuardRow(row);
      if (m) collected.set(m.uid, m);
    }

    if (page > 1 && list.length === 0) break;
    if (page < totalPages) await new Promise(res => setTimeout(res, 400));
  }

  return [...collected.values()];
}
