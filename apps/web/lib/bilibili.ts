import axios from 'axios';
import crypto from 'crypto';
import type { BilibiliUserInfo, BilibiliLiveStatus, BilibiliVideo, BilibiliDynamicItem } from '@/types/bilibili';

const BASE = 'https://api.bilibili.com';
const LIVE_BASE = 'https://api.live.bilibili.com';

const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Referer': 'https://space.bilibili.com/',
  'Accept': 'application/json',
};

/** B 站接口偶尔返回 http:// 或 // 开头的图片地址，HTTPS 页面加载会触发混合内容，统一转 https */
function toHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const u = raw.trim();
  if (!u) return '';
  if (u.startsWith('//')) return `https:${u}`;
  return u.replace(/^http:\/\//i, 'https://');
}

/**
 * B 站空间接口（acc/info、动态）在 WBI 签名之外还会做设备指纹校验：
 * 没有 buvid3 cookie 或者缺少 dm_* 参数时返回 -352「风控校验失败」。
 * 这几个值是浏览器端生成的静态指纹，服务端固定传即可。
 */
const DM_PARAMS = {
  dm_img_list: '[]',
  dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
  dm_cover_img_str:
    'QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwICgweDAwMDAzRTlCKSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzApLCBvciBzaW1pbGFy',
  dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
};

/** buvid3/buvid4 由 B 站下发，有效期很长，进程内复用即可 */
let buvidCookie: { value: string; ts: number } | null = null;
const BUVID_TTL = 12 * 60 * 60 * 1000;

async function getBuvidCookie(): Promise<string> {
  if (buvidCookie && Date.now() - buvidCookie.ts < BUVID_TTL) return buvidCookie.value;
  try {
    const { data } = await axios.get(`${BASE}/x/frontend/finger/spi`, { headers, timeout: 10000 });
    const b3: string = data?.data?.b_3 || '';
    const b4: string = data?.data?.b_4 || '';
    if (b3) {
      buvidCookie = { value: `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}`, ts: Date.now() };
      return buvidCookie.value;
    }
  } catch {
    // 拿不到就不带 cookie，部分接口仍可访问
  }
  return '';
}

async function apiHeaders(): Promise<Record<string, string>> {
  const cookie = await getBuvidCookie();
  return cookie ? { ...headers, Cookie: cookie } : headers;
}

/**
 * 缓存策略：避免服务器 IP 直连 B 站被风控。
 *
 * - 成功结果按各自 TTL 命中，TTL 必须明显长于前端刷新间隔，否则每次都必然 miss。
 * - 失败（含风控 -412/-352）进入冷却期，冷却期内不再打 B 站：
 *   有旧数据就返回旧数据（stale-while-error），没有就快速失败。
 * - 同一 key 的并发请求合并成一个上游请求。
 * - 状态挂在 globalThis 上，避免 dev 热更新重新实例化模块时被清空。
 */
type CacheEntry<T> = {
  data?: T;
  /** 数据写入时间 */
  ts: number;
  /** 冷却截止时间戳：在此之前不再请求上游 */
  errorUntil?: number;
  error?: string;
  inflight?: Promise<T>;
};

const CACHE_KEY = '__feiyan_bilibili_cache';
const g = globalThis as typeof globalThis & { [CACHE_KEY]?: Map<string, CacheEntry<unknown>> };
const cache: Map<string, CacheEntry<unknown>> = g[CACHE_KEY] ?? new Map<string, CacheEntry<unknown>>();
g[CACHE_KEY] = cache;

export const TTL = {
  /** 用户资料基本不变 */
  user: 30 * 60 * 1000,
  /** 直播状态需要及时，但允许略陈旧；前端 60s 轮询，这里 3 分钟才真正回源一次 */
  live: 3 * 60 * 1000,
  videos: 20 * 60 * 1000,
  dynamics: 20 * 60 * 1000,
};

/** 上游失败后的冷却时间：期间完全不碰 B 站 */
const ERROR_COOLDOWN_MS = 3 * 60 * 1000;

async function cached<T>(key: string, ttlMs: number, fetcher: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const entry = cache.get(key) as CacheEntry<T> | undefined;

  if (entry?.inflight) return entry.inflight;
  if (entry?.data !== undefined && now - entry.ts < ttlMs) return entry.data;
  if (entry?.errorUntil && now < entry.errorUntil) {
    if (entry.data !== undefined) return entry.data;
    throw new Error(entry.error || 'B 站接口暂时不可用，请稍后再试');
  }

  const prev = entry;
  const inflight = (async () => {
    try {
      const data = await fetcher();
      cache.set(key, { data, ts: Date.now() });
      return data;
    } catch (err) {
      // 保留旧数据供降级使用，同时标记冷却，冷却期内不再打上游
      cache.set(key, {
        data: prev?.data,
        ts: prev?.ts ?? 0,
        errorUntil: Date.now() + ERROR_COOLDOWN_MS,
        error: err instanceof Error ? err.message : 'B 站接口暂时不可用，请稍后再试',
      });
      throw err;
    }
  })();

  cache.set(key, { ...(prev ?? { ts: 0 }), inflight });
  return inflight;
}

// WBI 签名
const mixinKeyEncTab = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5,
  49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55,
  40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57,
  62, 11, 36, 20, 34, 44, 52,
];

function getMixinKey(orig: string): string {
  return mixinKeyEncTab.map(n => orig[n]).join('').slice(0, 32);
}

function encWbi(params: Record<string, string | number>, imgKey: string, subKey: string): string {
  const mixinKey = getMixinKey(imgKey + subKey);
  const wts = Math.round(Date.now() / 1000);
  const chrFilter = /[!'()*]/g;
  const allParams = { ...params, wts };
  const query = Object.keys(allParams)
    .sort()
    .map(key => {
      const value = String(allParams[key as keyof typeof allParams]).replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

let wbiKeys: { imgKey: string; subKey: string; ts: number } | null = null;

async function getWbiKeys(): Promise<{ imgKey: string; subKey: string }> {
  if (wbiKeys && Date.now() - wbiKeys.ts < 30 * 60 * 1000) {
    return wbiKeys;
  }
  const { data } = await axios.get(`${BASE}/x/web-interface/nav`, { headers, timeout: 10000 });
  const imgUrl: string = data.data?.wbi_img?.img_url || '';
  const subUrl: string = data.data?.wbi_img?.sub_url || '';
  const imgKey = imgUrl.split('/').pop()?.split('.')[0] || '';
  const subKey = subUrl.split('/').pop()?.split('.')[0] || '';
  wbiKeys = { imgKey, subKey, ts: Date.now() };
  return { imgKey, subKey };
}

export async function getUserInfo(uid: string): Promise<BilibiliUserInfo> {
  return cached(`user_${uid}`, TTL.user, async () => {
    const { imgKey, subKey } = await getWbiKeys();
    const query = encWbi({ mid: uid, ...DM_PARAMS }, imgKey, subKey);
    const { data } = await axios.get(`${BASE}/x/space/wbi/acc/info?${query}`, {
      headers: await apiHeaders(), timeout: 10000,
    });
    if (data.code !== 0) throw new Error(data.message || `B 站返回错误码 ${data.code}`);
    const info = data.data as BilibiliUserInfo;
    return info.face ? { ...info, face: toHttpsUrl(info.face) } : info;
  });
}

export async function getLiveStatus(uid: string): Promise<BilibiliLiveStatus> {
  return cached(`live_${uid}`, TTL.live, async () => {
    const { data } = await axios.get(`${LIVE_BASE}/room/v1/Room/get_status_info_by_uids`, {
      params: { 'uids[]': uid }, headers, timeout: 10000,
    });
    if (data.code !== 0) throw new Error(data.message || `B 站直播接口返回错误码 ${data.code}`);
    const info = data.data?.[uid];
    return {
      live_status: info?.live_status || 0,
      room_id: info?.room_id || 0,
      title: info?.title || '',
      cover: toHttpsUrl(info?.cover_from_user || info?.cover || ''),
      url: info?.room_id ? `https://live.bilibili.com/${info.room_id}` : '',
    };
  });
}

export async function getVideoList(uid: string, page = 1, pageSize = 30): Promise<{ videos: BilibiliVideo[]; total: number }> {
  return cached(`videos_${uid}_${page}_${pageSize}`, TTL.videos, async () => {
    const { imgKey, subKey } = await getWbiKeys();
    const params = { mid: uid, pn: page, ps: Math.min(pageSize, 50), order: 'pubdate' };
    const signedQuery = encWbi(params as Record<string, string | number>, imgKey, subKey);

    const { data } = await axios.get(`${BASE}/x/space/wbi/arc/search?${signedQuery}`, {
      headers, timeout: 10000,
    });
    // 风控返回的空列表不能当成真实数据缓存，否则页面会静默空掉 20 分钟
    if (data.code !== 0) throw new Error(data.message || `B 站稿件接口返回错误码 ${data.code}`);
    return {
      videos: data.data?.list?.vlist || [],
      total: data.data?.page?.count || 0,
    };
  });
}

export async function getDynamicList(uid: string): Promise<BilibiliDynamicItem[]> {
  return cached(`dynamics_${uid}`, TTL.dynamics, async () => {
    const { imgKey, subKey } = await getWbiKeys();
    const query = encWbi({
      host_mid: uid,
      features: 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote',
      platform: 'web',
      ...DM_PARAMS,
    }, imgKey, subKey);
    const { data } = await axios.get(`${BASE}/x/polymer/web-dynamic/v1/feed/space?${query}`, {
      headers: await apiHeaders(), timeout: 10000,
    });
    if (data.code !== 0) throw new Error(data.message || `B 站动态接口返回错误码 ${data.code}`);
    return (data.data?.items || []) as BilibiliDynamicItem[];
  });
}
