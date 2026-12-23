import { NextResponse } from 'next/server';
import axios from 'axios';

export const runtime = 'nodejs';

const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Referer': 'https://www.bilibili.com/',
  'Accept': 'application/json',
  'Cookie': 'buvid3=placeholder',
};

type VideosPayload = { videos: unknown[]; total: number };

/**
 * 稿件搜索缓存：首页每个访客都会定时刷新，不缓存的话每次都由服务器 IP 直连 B 站搜索接口，容易被风控。
 * 5 分钟内复用结果；同一时刻的并发请求共用一次 B 站请求；B 站报错时有旧数据就返回旧数据。
 */
const VIDEOS_CACHE_TTL_MS = 5 * 60 * 1000;
const VIDEOS_CACHE_MAX_KEYS = 20;
const videosCache = new Map<string, { data: VideosPayload; ts: number }>();
const videosInflight = new Map<string, Promise<VideosPayload>>();

const VIDEOS_ERROR_COOLDOWN_MS = 2 * 60 * 1000;
let videosErrorAt = 0;

function clampInt(raw: string | null, fallback: number, min: number, max: number) {
  const n = parseInt(raw || '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export async function GET(request: Request) {
  const uid = process.env.BILIBILI_UID;
  const keyword = process.env.BILIBILI_KEYWORD || '斐延';
  if (!uid) return NextResponse.json({ success: false, message: 'BILIBILI_UID not set' }, { status: 500 });
  const { searchParams } = new URL(request.url);
  // 限制取值范围，避免任意参数制造无限多的缓存 key 或直连请求
  const page = clampInt(searchParams.get('page'), 1, 1, 50);
  const pageSize = clampInt(searchParams.get('pageSize'), 9, 1, 30);
  const key = `${uid}:${keyword}:${page}:${pageSize}`;

  const cached = videosCache.get(key);
  const now = Date.now();
  if (cached && now - cached.ts < VIDEOS_CACHE_TTL_MS) {
    return NextResponse.json({ success: true, data: cached.data });
  }
  // 刚报过错：冷却期内不再直连，有旧数据就返回旧数据
  if (now - videosErrorAt < VIDEOS_ERROR_COOLDOWN_MS) {
    if (cached) return NextResponse.json({ success: true, data: cached.data });
    return NextResponse.json({ success: false, message: 'B站接口暂不可用，请稍后再试' }, { status: 503 });
  }

  let p = videosInflight.get(key);
  if (!p) {
    p = fetchVideos(uid, keyword, page, pageSize)
      .then(data => {
        if (!videosCache.has(key) && videosCache.size >= VIDEOS_CACHE_MAX_KEYS) {
          const oldest = videosCache.keys().next().value;
          if (oldest !== undefined) videosCache.delete(oldest);
        }
        videosCache.set(key, { data, ts: Date.now() });
        videosErrorAt = 0;
        return data;
      })
      .catch((e: unknown) => {
        videosErrorAt = Date.now();
        throw e;
      })
      .finally(() => {
        videosInflight.delete(key);
      });
    videosInflight.set(key, p);
  }

  try {
    const data = await p;
    return NextResponse.json({ success: true, data });
  } catch (e: unknown) {
    if (cached) return NextResponse.json({ success: true, data: cached.data });
    return NextResponse.json({ success: false, message: e instanceof Error ? e.message : 'error' }, { status: 500 });
  }
}

async function fetchVideos(uid: string, keyword: string, page: number, pageSize: number): Promise<VideosPayload> {
  const { data } = await axios.get('https://api.bilibili.com/x/web-interface/search/type', {
    params: { search_type: 'video', keyword, order: 'pubdate', page, pagesize: pageSize },
    headers, timeout: 10000,
  });
  if (data?.code !== 0) {
    throw new Error(typeof data?.message === 'string' ? data.message : `B站接口 code=${data?.code ?? '?'}`);
  }
  if (data.data?.result) {
    const videos = data.data.result
      .filter((v: { mid: number }) => String(v.mid) === uid)
      .map((v: { aid: number; bvid: string; title: string; pic: string; description: string; pubdate: number; duration: string; play: number; review: number }) => ({
        aid: v.aid,
        bvid: v.bvid,
        title: v.title.replace(/<[^>]+>/g, ''),
        pic: v.pic.startsWith('//') ? `https:${v.pic}` : v.pic.replace(/^http:\/\//i, 'https://'),
        description: v.description,
        created: v.pubdate,
        length: v.duration,
        play: v.play,
        video_review: v.review,
      }));
    return { videos, total: data.data.numResults || videos.length };
  }
  return { videos: [], total: 0 };
}
