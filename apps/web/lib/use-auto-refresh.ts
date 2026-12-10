'use client';

import { useEffect, useRef } from 'react';

/**
 * 页面长时间挂着时自动拉新数据：
 * - 标签页从后台切回前台 / 窗口重新获得焦点时立即刷新（与上次刷新间隔不足 minGapMs 则跳过）；
 * - 前台可见期间每 intervalMs 轮询一次；后台标签页不轮询，省流量。
 * enabled=false 时（如正在拖拽、编辑弹窗打开）暂停，避免刷新打断用户操作。
 */
export function useAutoRefresh(
  refresh: () => unknown,
  { intervalMs = 2 * 60 * 1000, minGapMs = 15 * 1000, enabled = true }: {
    intervalMs?: number;
    minGapMs?: number;
    enabled?: boolean;
  } = {},
) {
  const refreshRef = useRef(refresh);
  const enabledRef = useRef(enabled);
  const lastRunRef = useRef(Date.now());

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    function run(force: boolean) {
      if (!enabledRef.current || document.visibilityState !== 'visible') return;
      if (!force && Date.now() - lastRunRef.current < minGapMs) return;
      lastRunRef.current = Date.now();
      void refreshRef.current();
    }
    const onVisible = () => run(false);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    const timer = window.setInterval(() => run(true), intervalMs);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.clearInterval(timer);
    };
  }, [intervalMs, minGapMs]);
}
