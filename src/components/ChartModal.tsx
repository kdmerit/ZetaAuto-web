import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';

import { chartTimestamp, entryCandleIndex, firstEntryTime, movingAverageAngle, tradeChartFills, visibleCandleRange } from '../chartData';
import { chartIntervals } from '../chartIntervals';
import { chartMaStorageKey, loadChartMas, saveChartMas } from '../storage';
import { enrichMarketCandles, loadMarketIndicators, marketIndicatorStorageKey, saveMarketIndicators, withMarketIndicators } from '../marketIndicators';
import { chartAtrPeriod } from '../atr';
import { MarketIndicatorControls } from './MarketIndicatorControls';
import type { ChartData, ChartInterval, ChartMarker, EnrichedCandle, PriceLine } from '../types';

interface ChartModalProps {
  chart: ChartData;
  onClose: () => void;
  onLoadOlder?: () => Promise<boolean>;
  onFocusCandle?: (openTime: number) => Promise<number | null>;
  onIntervalChange?: (interval: ChartInterval, focusAt: number) => Promise<number | null>;
  loadingOlder?: boolean;
  historyError?: string | null;
}

interface CrosshairSelection {
  openTime: number;
  price: number;
}

interface FocusRequest {
  openTime: number | null;
  revision: number;
}

const maDefinitions = [
  { key: 'ma5' as const, label: 'MA5', color: '#C05CFF' },
  { key: 'ma10' as const, label: 'MA10', color: '#5B8CFF' },
  { key: 'ma20' as const, label: 'MA20', color: '#FF5C78' },
  { key: 'ma60' as const, label: 'MA60', color: '#39C98A' },
  { key: 'ma120' as const, label: 'MA120', color: '#AAB4C6' },
];
const maGapDefinitions = [
  { key: 'ma5-ma10', label: 'MA5 - MA10', first: 'ma5' as const, second: 'ma10' as const },
  { key: 'ma10-ma20', label: 'MA10 - MA20', first: 'ma10' as const, second: 'ma20' as const },
  { key: 'ma20-ma60', label: 'MA20 - MA60', first: 'ma20' as const, second: 'ma60' as const },
] as const;
const MIN_CHART_ZOOM = 0.25;
const MAX_CHART_ZOOM = 10;
const MAX_CHART_WIDTH = 80_000;

const lineStyles: Record<PriceLine['kind'], { label: string; color: string }> = {
  ENTRY: { label: '매수가', color: '#F0A34A' },
  FIRST_ENTRY: { label: '1차 매수가', color: '#F0A34A' },
  SECOND_ENTRY: { label: '2차 매수가', color: '#F0A34A' },
  AVERAGE_ENTRY: { label: '매수 평단가', color: '#AE7BFA' },
  SL: { label: 'SL', color: '#FF5C78' },
  INITIAL_SL: { label: '최초 SL', color: '#FF5C78' },
  INITIAL_TP: { label: '최초 TP', color: '#39C98A' },
  TP: { label: 'TP', color: '#39C98A' },
  FIXED_TP: { label: '고정 TP', color: '#C2DB64' },
  PARTIAL_TP: { label: '부분 TP', color: '#39C98A' },
  TRAILING_SL: { label: '트레일링 SL', color: '#C084FC' },
  TRAILING_REACHED: { label: '도달 ATR', color: '#F2C66D' },
  EXIT: { label: '청산가', color: '#AE7BFA' },
};

function formatPrice(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('ko-KR', { maximumSignificantDigits: 10 }) : '—';
}

function formatBandPrice(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const truncated = Math.trunc(value * 10_000) / 10_000;
  return truncated.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
}

function signedPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${formatPrice(value)}`;
}

function formatDate(value: number | string): string {
  const seconds = chartTimestamp(value);
  if (seconds === null) return '—';
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(seconds * 1000));
}

function signedPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function bodyPercent(candle: EnrichedCandle): number | null {
  return candle.open !== 0 ? (candle.close - candle.open) / candle.open * 100 : null;
}

function rangePercent(candle: EnrichedCandle): number | null {
  return candle.open !== 0 ? (candle.high - candle.low) / candle.open * 100 : null;
}

function lineY(price: number, min: number, max: number, height: number): number {
  if (!Number.isFinite(price) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) return height / 2;
  return ((max - price) / (max - min)) * height;
}

function ChartSvg({
  chart,
  visibleMas,
  selection,
  onSelect,
  onClear,
  focusRequest,
  onLoadOlder,
  loadingOlder,
  onViewTime,
}: {
  chart: ChartData;
  visibleMas: Record<string, boolean>;
  selection: CrosshairSelection | null;
  onSelect: (selection: CrosshairSelection) => void;
  onClear: () => void;
  focusRequest: FocusRequest;
  onLoadOlder?: () => Promise<boolean>;
  loadingOlder?: boolean;
  onViewTime: (openTime: number) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<{ pointerId: number; startX: number; startY: number; scrollLeft: number; moved: boolean; selection: CrosshairSelection | null } | null>(null);
  const previousViewRef = useRef<{ firstAt: number | undefined; step: number; focusRequest: FocusRequest | null } | null>(null);
  const requestedBeforeRef = useRef<number | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ distance: number; factor: number; anchorIndex: number } | null>(null);
  const pendingZoomLeftRef = useRef<number | null>(null);
  const [zoom, setZoom] = useState({ factor: 1 });
  const [pinching, setPinching] = useState(false);
  const [viewport, setViewport] = useState({ left: 0, width: 0, height: 0 });
  const plotClipId = useId();
  const syncViewport = useCallback(() => {
    const host = scrollRef.current;
    if (!host) return;
    const height = host.clientHeight;
    setViewport((current) => current.left === host.scrollLeft && current.width === host.clientWidth && current.height === height
      ? current
      : { left: host.scrollLeft, width: host.clientWidth, height });
  }, []);
  const selectedIndex = selection === null ? -1 : chart.candles.findIndex((candle) => candle.openTime === selection.openTime);
  const baseWidth = Math.max(760, Math.min(12_000, chart.candles.length * 14));
  const widthForZoom = (factor: number): number => Math.max(viewport.width || 320, Math.min(MAX_CHART_WIDTH, baseWidth * factor));
  const width = widthForZoom(zoom.factor);
  const height = Math.max(150, viewport.height);
  const volumeHeight = 64.8;
  const plotHeight = height - volumeHeight;
  const plotPadding = 24;
  const plotBottomPadding = 6;
  const priceHeight = plotHeight - plotPadding - plotBottomPadding;
  const step = width / Math.max(chart.candles.length, 1);
  const canvasWidth = width + Math.max(0, (viewport.width - step) / 2);
  const rangeStart = viewport.width > 0
    ? Math.max(0, Math.floor(viewport.left / step))
    : Math.max(0, (entryCandleIndex(chart) ?? 0) - 20);
  const rangeEnd = viewport.width > 0
    ? Math.min(chart.candles.length - 1, Math.ceil((viewport.left + viewport.width) / step) - 1)
    : Math.min(chart.candles.length - 1, rangeStart + 40);
  const { min, max, maxVolume } = useMemo(
    () => {
      const range = visibleCandleRange(chart.candles, rangeStart, rangeEnd);
      if (!chart.envelope && !chart.atrEnvelope && !chart.bollinger) return range;
      const first = chart.candles[rangeStart]?.openTime ?? 0;
      const last = chart.candles[rangeEnd]?.openTime ?? 0;
      let low = range.min; let high = range.max;
      for (const band of [...(chart.envelope?.bands ?? []), ...(chart.envelope2?.bands ?? []), ...(chart.atrEnvelope?.bands ?? []), ...(chart.bollinger?.bands ?? [])]) if (band.openTime >= first && band.openTime <= last) {
        low = Math.min(low, band.lower); high = Math.max(high, band.upper);
      }
      const padding = (high - low) * 0.02;
      return { min: low - padding, max: high + padding, maxVolume: range.maxVolume };
    },
    [chart.candles, chart.envelope, chart.atrEnvelope, chart.bollinger, rangeStart, rangeEnd],
  );
  const drawStart = Math.max(0, rangeStart - 1);
  const drawEnd = Math.min(chart.candles.length - 1, rangeEnd + 1);
  const drawnCandles = chart.candles.slice(drawStart, drawEnd + 1);
  const envelopeByTime = useMemo(() => new Map(chart.envelope?.bands.map(band => [band.openTime, band]) ?? []), [chart.envelope]);
  const envelope2ByTime = useMemo(() => new Map(chart.envelope2?.bands.map(band => [band.openTime, band]) ?? []), [chart.envelope2]);
  const atrByTime = useMemo(() => new Map(chart.atrEnvelope?.bands.map(band => [band.openTime, band]) ?? []), [chart.atrEnvelope]);
  const bollingerByTime = useMemo(() => new Map(chart.bollinger?.bands.map(band => [band.openTime, band]) ?? []), [chart.bollinger]);
  const reportViewTime = (): void => {
    const host = scrollRef.current;
    if (!host) return;
    const index = Math.max(0, Math.min(chart.candles.length - 1, Math.floor((host.scrollLeft + host.clientWidth / 2) / step)));
    const candle = chart.candles[index];
    if (candle) onViewTime(candle.openTime);
  };
  useLayoutEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    const previous = previousViewRef.current;
    let completedFocus = previous?.focusRequest ?? null;
    if (pendingZoomLeftRef.current !== null) {
      host.scrollLeft = Math.max(0, pendingZoomLeftRef.current);
      pendingZoomLeftRef.current = null;
    } else if (!previous || previous.focusRequest !== focusRequest) {
      const focusIndex = focusRequest.openTime === null
        ? entryCandleIndex(chart)
        : chart.candles.findIndex(candle => candle.openTime === focusRequest.openTime);
      if (focusIndex !== null && focusIndex >= 0) {
        const focusLeft = (focusIndex + 0.5) * step - host.clientWidth / 2;
        host.scrollLeft = Math.max(0, Math.min(focusLeft, width - host.clientWidth));
        completedFocus = focusRequest;
      }
    } else if (previous.firstAt !== chart.candles[0]?.openTime) {
      const prepended = chart.candles.findIndex((candle) => candle.openTime === previous.firstAt);
      if (prepended >= 0) host.scrollLeft = (host.scrollLeft / previous.step + prepended) * step;
    }
    // An async page update can land after the focus request; consume it only
    // once the requested candle is actually present.
    previousViewRef.current = { firstAt: chart.candles[0]?.openTime, step, focusRequest: completedFocus };
    syncViewport();
    reportViewTime();
  }, [chart, step, width, focusRequest, syncViewport, zoom, onViewTime]);
  useLayoutEffect(() => {
    const host = scrollRef.current;
    if (!host) return undefined;
    const observer = new ResizeObserver(syncViewport);
    observer.observe(host);
    window.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('resize', syncViewport);
    const preventBrowserPinch = (event: TouchEvent): void => {
      if (event.touches.length >= 2) event.preventDefault();
    };
    host.addEventListener('touchstart', preventBrowserPinch, { passive: false });
    host.addEventListener('touchmove', preventBrowserPinch, { passive: false });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', syncViewport);
      window.visualViewport?.removeEventListener('resize', syncViewport);
      host.removeEventListener('touchstart', preventBrowserPinch);
      host.removeEventListener('touchmove', preventBrowserPinch);
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
    };
  }, [syncViewport, focusRequest.revision]);
  const candleWidth = Math.max(3, step * 0.48);
  const markerByIndex = useMemo(() => {
    const map = new Map<number, ChartMarker[]>();
    for (const marker of chart.markers) {
      const current = map.get(marker.candleIndex) ?? [];
      current.push(marker);
      map.set(marker.candleIndex, current);
    }
    return map;
  }, [chart.markers]);
  const closeMarker = chart.markers.find(marker => marker.kind === 'CLOSE') ?? chart.executions?.find(marker => marker.kind === 'CLOSE');
  const entryMarker = chart.markers.find(marker => marker.kind === 'ENTRY') ?? chart.executions?.find(marker => marker.kind === 'ENTRY');
  const closeIsProfit = chart.exitProfit ?? (chart.side !== null && entryMarker !== undefined && closeMarker !== undefined
    ? chart.side === 'LONG' ? closeMarker.price > entryMarker.price : closeMarker.price < entryMarker.price
    : false);
  const xFor = (index: number): number => (index + 0.5) * step;
  const yFor = (price: number): number => lineY(price, min, max, priceHeight) + plotPadding;
  const pointString = (key: keyof EnrichedCandle): string => drawnCandles
    .map((candle, index) => typeof candle[key] === 'number' && Number.isFinite(candle[key] as number) ? `${xFor(drawStart + index)},${yFor(candle[key] as number)}` : '')
    .filter(Boolean)
    .join(' ');

  const selectPointer = (event: PointerEvent<SVGSVGElement>, origin?: NonNullable<typeof gestureRef.current>): void => {
    if (chart.candles.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const anchorIndex = origin?.selection ? chart.candles.findIndex(candle => candle.openTime === origin.selection!.openTime) : -1;
    const x = anchorIndex >= 0 && origin
      ? xFor(anchorIndex) + (event.clientX - origin.startX) / rect.width * canvasWidth
      : (event.clientX - rect.left) / rect.width * canvasWidth;
    const boundedX = Math.max(viewport.left, Math.min(viewport.left + viewport.width - 1, x));
    if (!origin && boundedX >= width) return;
    const index = Math.max(0, Math.min(chart.candles.length - 1, Math.floor(boundedX / step)));
    const candle = chart.candles[index];
    if (!candle) return;
    const pointerY = origin?.selection
      ? yFor(origin.selection.price) + (event.clientY - origin.startY) / rect.height * height
      : (event.clientY - rect.top) / rect.height * height;
    const y = Math.max(plotPadding, Math.min(plotHeight - plotBottomPadding, pointerY));
    const price = max - (y - plotPadding) / priceHeight * (max - min);
    onSelect({ openTime: candle.openTime, price });
  };

  const requestOlderAtEdge = (): void => {
    const firstAt = chart.candles[0]?.openTime;
    if (!onLoadOlder || loadingOlder || selection || pinchRef.current || !scrollRef.current || scrollRef.current.scrollLeft > 16 || firstAt === undefined || requestedBeforeRef.current === firstAt) return;
    requestedBeforeRef.current = firstAt;
    void onLoadOlder().finally(() => { requestedBeforeRef.current = null; });
  };

  const forgetPointer = (pointerId: number): void => {
    pointersRef.current.delete(pointerId);
    gestureRef.current = null;
    if (pointersRef.current.size < 2) {
      pinchRef.current = null;
      setPinching(false);
    }
  };

  return (
    <div className="chart-frame">
    {/* A fresh scroller cancels native fling momentum for explicit fill jumps,
        while the chart component retains its zoom and loaded candle data. */}
    <div key={focusRequest.revision} ref={scrollRef} className={`chart-scroll${selection === null ? '' : ' crosshair-active'}${pinching ? ' pinching' : ''}`} onScroll={() => {
      if (scrollFrameRef.current === null) scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        syncViewport();
        reportViewTime();
      });
      requestOlderAtEdge();
    }}>
      <svg
        className="chart-svg"
        role="img"
        aria-label={chart.market ? '종목 캔들 차트' : '백테스트 캔들 차트'}
        viewBox={`0 0 ${canvasWidth} ${height}`}
        width={canvasWidth}
        height={height}
        data-candle-count={chart.candles.length}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          if (pointersRef.current.size === 2 && scrollRef.current) {
            const [first, second] = [...pointersRef.current.values()];
            if (!first || !second) return;
            const host = scrollRef.current;
            const centerX = (first.x + second.x) / 2 - host.getBoundingClientRect().left;
            pinchRef.current = {
              distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
              factor: zoom.factor,
              anchorIndex: (host.scrollLeft + centerX) / step,
            };
            gestureRef.current = null;
            setPinching(true);
            for (const pointerId of pointersRef.current.keys()) event.currentTarget.setPointerCapture(pointerId);
            event.preventDefault();
            return;
          }
          if (!event.isPrimary || pointersRef.current.size !== 1) return;
          gestureRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, scrollLeft: scrollRef.current?.scrollLeft ?? 0, moved: false, selection };
          if (selection !== null) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
          } else if (event.pointerType === 'mouse') event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerUp={(event) => {
          const gesture = gestureRef.current;
          forgetPointer(event.pointerId);
          if (!gesture || gesture.pointerId !== event.pointerId) return;
          const moved = gesture.moved || Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > 6;
          if (!moved) {
            if (gesture.selection) onClear();
            else selectPointer(event);
          } else if (!gesture.selection) requestOlderAtEdge();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={(event) => forgetPointer(event.pointerId)}
        onLostPointerCapture={(event) => {
          if (event.target === event.currentTarget) forgetPointer(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (pointersRef.current.has(event.pointerId)) pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          const pinch = pinchRef.current;
          if (pinch && scrollRef.current && pointersRef.current.size >= 2) {
            const [first, second] = [...pointersRef.current.values()];
            if (!first || !second) return;
            const distance = Math.hypot(first.x - second.x, first.y - second.y);
            const factor = Math.max(MIN_CHART_ZOOM, Math.min(MAX_CHART_ZOOM, pinch.factor * distance / pinch.distance));
            const centerX = (first.x + second.x) / 2 - scrollRef.current.getBoundingClientRect().left;
            pendingZoomLeftRef.current = pinch.anchorIndex * widthForZoom(factor) / Math.max(chart.candles.length, 1) - centerX;
            setZoom({ factor });
            event.preventDefault();
            return;
          }
          const gesture = gestureRef.current;
          if (!gesture || gesture.pointerId !== event.pointerId) return;
          if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > 6) gesture.moved = true;
          if (!gesture.moved) return;
          if (gesture.selection) selectPointer(event, gesture);
          else if (event.pointerType === 'mouse' && scrollRef.current) {
            scrollRef.current.scrollLeft = gesture.scrollLeft + gesture.startX - event.clientX;
          }
        }}
      >
        <defs><clipPath id={plotClipId}><rect x="0" y="0" width={canvasWidth} height={plotHeight} /></clipPath></defs>
        <rect width={canvasWidth} height={height} fill="#202D42" rx="10" />
        {[0, 1, 2, 3, 4].map((index) => (
          <line key={`grid-${index}`} x1="0" x2={canvasWidth} y1={(plotHeight / 4) * index} y2={(plotHeight / 4) * index} stroke="#34435B" strokeWidth="1" />
        ))}
        <g clipPath={`url(#${plotClipId})`}>
        {chart.envelope ? (['upper', 'center', 'lower'] as const).map(key => <polyline key={`envelope-${key}`} className={`envelope-band envelope-${key}`}
          points={drawnCandles.flatMap((candle, offset) => {
            const band = envelopeByTime.get(candle.openTime);
            return band ? [`${(drawStart + offset + 0.5) * step},${yFor(band[key])}`] : [];
          }).join(' ')} fill="none" stroke="#CFB1FF" strokeWidth={key === 'center' ? 1 : 1.8} opacity={key === 'center' ? 0.6 : 0.95} strokeDasharray={key === 'center' ? '3 4' : undefined}>
          <title>{`엔벨로프 ${key === 'upper' ? '상단' : key === 'lower' ? '하단' : '중심선'} · ${chart.envelope!.interval} SMA${chart.envelope!.period} ±${chart.envelope!.deviationPercent}%`}</title>
        </polyline>) : null}
        {chart.envelope2 ? (['upper', 'center', 'lower'] as const).map(key => <polyline key={`envelope2-${key}`} className={`envelope2-band envelope2-${key}`}
          points={drawnCandles.flatMap((candle, offset) => {
            const band = envelope2ByTime.get(candle.openTime);
            return band ? [`${(drawStart + offset + 0.5) * step},${yFor(band[key])}`] : [];
          }).join(' ')} fill="none" stroke="#7EA2FF" strokeWidth={key === 'center' ? 1 : 1.8} opacity={key === 'center' ? 0.6 : 0.95} strokeDasharray={key === 'center' ? '3 4' : undefined}>
          <title>{`엔벨로프 2 ${key === 'upper' ? '상단' : key === 'lower' ? '하단' : '중심선'} · ${chart.envelope2!.interval} SMA${chart.envelope2!.period} ±${chart.envelope2!.deviationPercent}%`}</title>
        </polyline>) : null}
        {chart.atrEnvelope ? (['upper', 'center', 'lower'] as const).map(key => <polyline key={`atr-${key}`} className={`atr-band atr-${key}`}
          points={drawnCandles.flatMap((candle, offset) => { const band = atrByTime.get(candle.openTime); return band ? [`${(drawStart + offset + .5) * step},${yFor(band[key])}`] : []; }).join(' ')}
          fill="none" stroke={key === 'center' ? '#F2C66D' : '#64D8E8'} strokeWidth={key === 'center' ? 1.2 : 1.8} opacity=".95" strokeDasharray={key === 'center' ? '3 4' : undefined}>
          <title>{`ATR 엔벨로프 ${key === 'upper' ? '상단' : key === 'lower' ? '하단' : '중심선'} · EMA${chart.atrEnvelope!.emaPeriod} · ATR${chart.atrEnvelope!.atrPeriod} ×${chart.atrEnvelope!.multiplier}`}</title>
        </polyline>) : null}
        {chart.bollinger ? (['upper', 'center', 'lower'] as const).map(key => <polyline key={`bollinger-${key}`} className={`bollinger-band bollinger-${key}`}
          points={drawnCandles.flatMap((candle, offset) => { const band = bollingerByTime.get(candle.openTime); return band ? [`${(drawStart + offset + .5) * step},${yFor(band[key])}`] : []; }).join(' ')}
          fill="none" stroke="#F0B45D" strokeWidth={key === 'center' ? 1.1 : 1.7} opacity={key === 'center' ? '.7' : '.9'} strokeDasharray={key === 'center' ? '3 4' : undefined}>
          <title>{`볼린저밴드 ${key === 'upper' ? '상단' : key === 'lower' ? '하단' : '중심선'} · 기간${chart.bollinger!.period} · 표준편차 ×${chart.bollinger!.multiplier}`}</title>
        </polyline>) : null}
        {chart.waves.filter((wave) => wave.startIndex <= drawEnd && wave.endIndex >= drawStart).map((wave) => {
          const x = Math.max(0, wave.startIndex) * step;
          const w = Math.max(step, (wave.endIndex - wave.startIndex + 1) * step);
          const top = yFor(wave.high);
          const bottom = yFor(wave.low);
          const color = wave.label === 'CURRENT' ? 'rgba(91,213,165,.20)' : wave.label === 'PREVIOUS' ? 'rgba(126,162,255,.20)' : 'rgba(240,180,93,.20)';
          return <rect key={wave.label} x={x} y={Math.min(top, bottom)} width={w} height={Math.abs(bottom - top)} fill={color} stroke={color.replace('.20', '.8')} strokeWidth="1" />;
        })}
        {maDefinitions.filter((definition) => visibleMas[definition.key]).map((definition) => (
          <polyline key={definition.key} points={pointString(definition.key)} fill="none" stroke={definition.color} strokeWidth="2" opacity=".95" />
        ))}
        {chart.priceLines.filter(priceLine => priceLine.kind !== 'TRAILING_SL' && priceLine.kind !== 'TRAILING_REACHED').map((priceLine) => {
          const y = yFor(priceLine.price);
          if (!Number.isFinite(y) || y < 0 || y > plotHeight) return null;
          const style = priceLine.kind === 'EXIT' && chart.exitReason === 'SL' ? lineStyles.SL : lineStyles[priceLine.kind];
          return <line key={`${priceLine.kind}-${priceLine.price}`} x1="0" x2={canvasWidth} y1={y} y2={y} stroke={style.color} strokeWidth="1.4" strokeDasharray="4 5" />;
        })}
        {chart.priceLines.filter(priceLine => priceLine.kind === 'TRAILING_SL').map((priceLine) => {
          const y = yFor(priceLine.price);
          if (!Number.isFinite(y) || y < 0 || y > plotHeight) return null;
          const color = 'hsl(' + (260 + Math.min(priceLine.stage ?? 1, 8) * 12) + ' 80% 72%)';
          return <line key={'solid-trail-' + (priceLine.stage ?? '') + '-' + priceLine.price} x1="0" x2={canvasWidth} y1={y} y2={y} stroke={color} strokeWidth="1.8">
            <title>{'트레일링 SL +' + (priceLine.stage ?? 0) + 'ATR · ' + formatPrice(priceLine.price)}</title>
          </line>;
        })}
        {chart.priceLines.filter(priceLine => priceLine.kind === 'TRAILING_REACHED').map((priceLine) => {
          const y = yFor(priceLine.price);
          if (!Number.isFinite(y) || y < 0 || y > plotHeight) return null;
          return <line key={'reached-atr-' + (priceLine.stage ?? '') + '-' + priceLine.price} x1="0" x2={canvasWidth} y1={y} y2={y} stroke="#F2C66D" strokeWidth="1.4" strokeDasharray="2 3">
            <title>{'도달 +' + (priceLine.stage ?? 0) + 'ATR · ' + formatPrice(priceLine.price)}</title>
          </line>;
        })}
        {drawnCandles.map((candle, offset) => {
          const index = drawStart + offset;
          const x = xFor(index);
          const openY = yFor(candle.open);
          const closeY = yFor(candle.close);
          const highY = yFor(candle.high);
          const lowY = yFor(candle.low);
          const positive = candle.close >= candle.open;
          const color = positive ? '#5BD5A5' : '#FF8A8A';
          const markers = markerByIndex.get(index) ?? [];
          return (
            <g key={`candle-${candle.openTime}`} data-candle-index={index}>
              <line x1={x} x2={x} y1={highY} y2={lowY} stroke={color} strokeWidth="1.2" />
              <rect x={x - candleWidth / 2} y={Math.min(openY, closeY)} width={candleWidth} height={Math.max(2, Math.abs(closeY - openY))} fill={color} rx="1" />
              {markers.map((marker, markerIndex) => (
                <g key={marker.id} data-marker-kind={marker.kind} transform={`translate(${x - 10 + markerIndex * 20},${marker.kind === 'CLOSE' || marker.kind === 'PARTIAL_TP' ? highY - 24 : lowY + 8})`}>
                  {marker.kind === 'PYRAMID_ENTRY' ? <title>불타기 · {formatPrice(marker.price)} · 수량 {formatPrice(marker.quantity)}</title> : null}
                  <rect width="20" height="20" rx="5" fill={marker.label === 'C' ? closeIsProfit ? '#39C98A' : '#FF5C78' : marker.label === 'S' ? '#FF5C78' : '#7EA2FF'} />
                  <text x="10" y="14" textAnchor="middle" fill="#071020" fontSize="13" fontWeight="800">{marker.label}</text>
                </g>
              ))}
            </g>
          );
        })}
        </g>
        {drawnCandles.map((candle, offset) => {
          const volume = Math.max(0, Math.min(1, candle.volume / maxVolume)) * (volumeHeight - 8);
          return <rect key={`volume-${candle.openTime}`} x={xFor(drawStart + offset) - candleWidth / 2} y={height - 2 - volume} width={candleWidth} height={volume} fill={candle.close >= candle.open ? '#5BD5A5' : '#FF8A8A'} opacity=".7" />;
        })}
        {selectedIndex >= 0 && selection ? (
          <>
            <line className="crosshair-vertical" x1={xFor(selectedIndex)} x2={xFor(selectedIndex)} y1="0" y2={height} stroke="#FFFFFF" strokeWidth="1" strokeDasharray="3 5" />
            <line className="crosshair-horizontal" x1="0" x2={canvasWidth} y1={yFor(selection.price)} y2={yFor(selection.price)} stroke="#FFFFFF" strokeWidth="1" strokeDasharray="3 5" />
          </>
        ) : null}
      </svg>
    </div>
    {selection ? <span className="crosshair-price" style={{ top: Math.max(12, Math.min(plotHeight - 12, yFor(selection.price))) }}>{formatPrice(selection.price)}</span> : null}
    </div>
  );
}

export function ChartModal({ chart: sourceChart, onClose, onLoadOlder, onFocusCandle, onIntervalChange, loadingOlder, historyError }: ChartModalProps) {
  const [indicatorSettings, setIndicatorSettings] = useState(loadMarketIndicators);
  const chartWithAtr = useMemo(() => {
    if (sourceChart.candles.every(candle => candle.marketMetrics !== undefined)) return sourceChart;
    const rows = sourceChart.market?.sourceCandles ?? sourceChart.candles;
    const candles = enrichMarketCandles(rows, sourceChart.interval, sourceChart.market ? chartAtrPeriod : undefined);
    return { ...sourceChart, candles: candles.slice(-sourceChart.candles.length) };
  }, [sourceChart]);
  const chart = useMemo(() => withMarketIndicators(chartWithAtr, indicatorSettings, { includeSecondaryBands: !chartWithAtr.market }), [chartWithAtr, indicatorSettings]);
  const backdropPointer = useRef<number | null>(null);
  const viewTimeRef = useRef<number | null>(null);
  const rememberViewTime = useCallback((openTime: number) => { viewTimeRef.current = openTime; }, []);
  const [visibleMas, setVisibleMas] = useState(loadChartMas);
  const [selection, setSelection] = useState<CrosshairSelection | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest>({ openTime: null, revision: 0 });
  const [focusing, setFocusing] = useState(false);
  const [switching, setSwitching] = useState<ChartInterval | null>(null);
  const [focusError, setFocusError] = useState<string | null>(null);
  const fills = useMemo(() => tradeChartFills(chart), [chart]);
  const chartWithExit = useMemo(() => {
    if (!fills.close || chart.priceLines.some(line => line.kind === 'EXIT')) return chart;
    return { ...chart, priceLines: [...chart.priceLines, { kind: 'EXIT' as const, price: fills.close.price }] };
  }, [chart, fills.close]);
  const exitLabel = chart.exitReason === 'SL' ? 'SL' : '청산가';
  const exitIsProfit = chart.exitProfit ?? (chart.side !== null && fills.entry !== null && fills.close !== null
    ? chart.side === 'LONG' ? fills.close.price > fills.entry.price : fills.close.price < fills.entry.price
    : null);
  const exitLinkTone = exitLabel === 'SL' ? ' stop' : exitIsProfit === false ? ' loss' : '';
  const focusExecution = async (fill: ChartMarker): Promise<void> => {
    if (focusing || switching || loadingOlder) return;
    setFocusing(true);
    setFocusError(null);
    try {
      const currentCandle = chart.candles.find(candle => candle.openTime <= fill.openTime && fill.openTime < candle.closeTime);
      const focusOpenTime = currentCandle?.openTime ?? (onFocusCandle ? await onFocusCandle(fill.openTime) : null);
      if (focusOpenTime === null) return;
      setSelection(null);
      setFocusRequest(current => ({ openTime: focusOpenTime, revision: current.revision + 1 }));
    } catch {
      setFocusError('체결 캔들을 불러오지 못했습니다. 다시 눌러 주세요.');
    } finally {
      setFocusing(false);
    }
  };
  const changeInterval = async (interval: ChartInterval): Promise<void> => {
    if (!onIntervalChange || interval === chart.interval || switching || focusing || loadingOlder) return;
    const focusAt = selection?.openTime ?? viewTimeRef.current ?? firstEntryTime(chart) ?? chart.candles[0]?.openTime;
    if (focusAt === undefined || focusAt === null) return;
    setSwitching(interval);
    setFocusError(null);
    try {
      const nextFocus = await onIntervalChange(interval, focusAt);
      if (nextFocus === null) return;
      setSelection(null);
      setFocusRequest(current => ({ openTime: nextFocus, revision: current.revision + 1 }));
    } catch {
      setFocusError('차트 주기를 변경하지 못했습니다. 다시 눌러 주세요.');
    } finally {
      setSwitching(null);
    }
  };
  useEffect(() => {
    const refresh = () => { setVisibleMas(loadChartMas()); setIndicatorSettings(loadMarketIndicators()); };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === chartMaStorageKey || event.key === marketIndicatorStorageKey) refresh();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const selectedIndex = selection === null ? -1 : chart.candles.findIndex((candle) => candle.openTime === selection.openTime);
  const selected = chart.candles[selectedIndex] ?? null;
  // Keep the readout's space while hidden so tapping never resizes the plot.
  const infoIndex = selectedIndex >= 0 ? selectedIndex : entryCandleIndex(chart) ?? 0;
  const infoCandle = chart.candles[infoIndex] ?? null;
  const metrics = infoCandle?.marketMetrics;
  const barAtr = metrics?.averageTrueRange14 !== undefined;
  const atrValue = barAtr ? metrics?.averageTrueRange14 : metrics?.averageTrueRange20d;
  const atrWindow = barAtr ? '해당 주기 최근 14봉' : '직전 20일';
  const infoEnvelopeBand = infoCandle
    ? chart.envelope?.bands.find(band => band.openTime === infoCandle.openTime) ?? null
    : null;
  const infoEnvelope2Band = infoCandle
    ? chart.envelope2?.bands.find(band => band.openTime === infoCandle.openTime) ?? null
    : null;
  const infoAtrBand = infoCandle
    ? chart.atrEnvelope?.bands.find(band => band.openTime === infoCandle.openTime) ?? null
    : null;
  const infoBollingerBand = infoCandle
    ? chart.bollinger?.bands.find(band => band.openTime === infoCandle.openTime) ?? null
    : null;
  const selectedReadings = !infoCandle
    ? []
    : maDefinitions.filter((definition) => visibleMas[definition.key]).map((definition) => {
        const value = infoCandle[definition.key];
        const deviation = typeof value === 'number' && value !== 0 ? (infoCandle.close - value) / value * 100 : null;
        return { ...definition, value, deviation, angle: movingAverageAngle(chart.candles, infoIndex, definition.key) };
      });
  const selectedMaGaps = !infoCandle
    ? []
    : maGapDefinitions.filter((definition) => visibleMas[definition.first] && visibleMas[definition.second]).map((definition) => {
        const first = infoCandle[definition.first];
        const second = infoCandle[definition.second];
        const difference = typeof first === 'number' && typeof second === 'number'
          && Number.isFinite(first) && Number.isFinite(second)
          ? first - second
          : null;
        const percent = difference !== null && typeof second === 'number' && second !== 0 ? difference / second * 100 : null;
        return { ...definition, difference, percent };
      });
  return (
    <div className="modal-backdrop" role="presentation"
      onPointerDown={(event) => { backdropPointer.current = event.target === event.currentTarget ? event.pointerId : null; }}
      onPointerUp={(event) => {
        const close = backdropPointer.current === event.pointerId && event.target === event.currentTarget;
        backdropPointer.current = null;
        if (close) onClose();
      }}
      onPointerCancel={() => { backdropPointer.current = null; }}
    >
      <section className={`chart-modal${chart.market ? ' market-chart-modal' : ''}`} role="dialog" aria-modal="true" aria-label={chart.market ? '종목 차트' : '백테스트 차트'}>
        <div className="chart-header">
          <div>
            <p className="eyebrow">{chart.interval.toUpperCase()} · {chart.market ? 'CHART' : 'BACKTEST'}</p>
            <h2><button className="chart-symbol-close" type="button" onClick={onClose} aria-label={`${chart.symbol} 팝업 닫기`}>{chart.symbol}</button> {!chart.market ? <span className={chart.side === 'LONG' ? 'long-text' : 'short-text'}>{chart.side === 'LONG' ? '롱' : '숏'}</span> : null}</h2>
            <p className="muted chart-reference">{formatDate(fills.entry?.sourceOpenTime ?? firstEntryTime(chart) ?? chart.referenceAt)}</p>
          </div>
          <button className="close-button" type="button" onClick={onClose} aria-label="차트 닫기">×</button>
        </div>
        <div className="ma-panel" role="group" aria-label="이동평균선 선택">
          <div className="ma-toggles">
            {maDefinitions.map((definition) => (
              <label className="ma-toggle" key={definition.key} style={{ '--ma-color': definition.color } as CSSProperties}>
                <input type="checkbox" checked={visibleMas[definition.key]} onChange={(event) => {
                  const next = { ...visibleMas, [definition.key]: event.target.checked };
                  saveChartMas(next);
                  setVisibleMas(next);
                }} />
                <span>{definition.label}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="chart-intervals" role="group" aria-label="차트 캔들 주기" aria-busy={switching !== null}>
          {chartIntervals.map(interval => (
            <button type="button" key={interval} className={chart.interval === interval ? 'selected' : ''} aria-pressed={chart.interval === interval}
              disabled={!onIntervalChange || loadingOlder || focusing || switching !== null}
              onClick={() => { void changeInterval(interval); }}>{interval}</button>
          ))}
        </div>
        {chart.market ? <MarketIndicatorControls value={indicatorSettings} onApply={value => { saveMarketIndicators(value); setIndicatorSettings(value); }} /> : null}
        {chart.envelope && !chart.market ? <p className="envelope-chart-caption">엔벨로프 {chart.envelope.interval} · SMA{chart.envelope.period} · ±{chart.envelope.deviationPercent}%</p> : null}
        {chart.atrEnvelope?.interval && !chart.market ? <p className="envelope-chart-caption atr-envelope-caption">ATR 엔벨로프 {chart.atrEnvelope.interval} · EMA{chart.atrEnvelope.emaPeriod} · ATR{chart.atrEnvelope.atrPeriod} × {chart.atrEnvelope.multiplier}</p> : null}
        <ChartSvg chart={chartWithExit} visibleMas={visibleMas} selection={selection} onSelect={setSelection} onClear={() => setSelection(null)} focusRequest={focusRequest} onLoadOlder={onLoadOlder} loadingOlder={loadingOlder || focusing || switching !== null} onViewTime={rememberViewTime} />
        <div className="chart-readout">
          <div className="candle-info-heading">
            <strong className={selected ? undefined : 'candle-info-hidden'} aria-hidden={!selected}>{infoCandle ? formatDate(infoCandle.openTime) : ''}</strong>
            {!chart.market ? <div className="trade-price-links" role="group" aria-label="체결 가격 이동">
              {([['entry', '매수가', fills.entry], ['close', exitLabel, fills.close]] as const).map(([kind, label, fill]) => (
                <button className={`trade-price-link ${kind}${kind === 'close' ? exitLinkTone : ''}`} key={kind} type="button" disabled={!fill || focusing || switching !== null || loadingOlder}
                  aria-label={fill ? `${label} ${formatPrice(fill.price)} · ${kind === 'entry' ? '최초 매수' : '최종 청산'} 지점으로 이동` : `${label} 정보 없음`}
                  onClick={() => { if (fill) void focusExecution(fill); }}>{label} {fill ? formatPrice(fill.price) : '—'}</button>
              ))}
            </div> : null}
          </div>
          {infoCandle ? (
            <div className={`candle-info${selected ? '' : ' candle-info-hidden'}`} aria-hidden={!selected}>
              {metrics ? (
                <span className="market-true-range positive" title={`${atrWindow}의 TR 단순평균 · 선택 봉 포함 · ${metrics.atrSamples ?? 0}/${metrics.expectedAtrSamples ?? 0}봉`}>
                  {barAtr ? 'ATR14' : 'ATR'} {atrValue == null ? '—' : formatPrice(atrValue)} ({metrics.atrPercent == null ? '—' : `${metrics.atrPercent.toFixed(2)}%`})
                </span>
              ) : null}
              <span>시가 {formatPrice(infoCandle.open)} · 고가 {formatPrice(infoCandle.high)}</span>
              <span>저가 {formatPrice(infoCandle.low)} · 종가 {formatPrice(infoCandle.close)}</span>
              {infoEnvelopeBand ? <span className="candle-envelope-prices">엔벨 상단 {formatBandPrice(infoEnvelopeBand.upper)} · 하단 {formatBandPrice(infoEnvelopeBand.lower)}</span> : null}
              {infoEnvelope2Band ? <span className="candle-envelope2-prices">엔벨 2 상단 {formatBandPrice(infoEnvelope2Band.upper)} · 하단 {formatBandPrice(infoEnvelope2Band.lower)}</span> : null}
              {infoAtrBand ? <span className="candle-atr-prices">ATR 엔벨 상단 {formatBandPrice(infoAtrBand.upper)} · 하단 {formatBandPrice(infoAtrBand.lower)}</span> : null}
              {infoBollingerBand ? <span className="candle-bollinger-prices">볼린저 상단 {formatBandPrice(infoBollingerBand.upper)} · 하단 {formatBandPrice(infoBollingerBand.lower)}</span> : null}
              <div className="candle-change-row"><span>몸통 <em className={infoCandle.close >= infoCandle.open ? 'positive' : 'negative'}>{signedPercent(bodyPercent(infoCandle))}</em></span><span>최대 {signedPercent(rangePercent(infoCandle))}</span></div>
              <span className={chart.market ? 'market-volume' : undefined} title={metrics ? `현재 캔들 제외 · 직전 120일 ${metrics.volumeSamples.toLocaleString()}/${metrics.expectedVolumeSamples.toLocaleString()}봉` : undefined}>
                거래량 {formatPrice(infoCandle.volume)}{chart.market && metrics ? <>
                  {' / '}{metrics.averageVolume120d === null ? '—' : formatPrice(metrics.averageVolume120d)} ({metrics.volumePercent === null ? '—' : `${metrics.volumePercent.toFixed(1)}%`})
                  {metrics.volumeSamples < metrics.expectedVolumeSamples ? ` · 확보 ${metrics.volumeSamples.toLocaleString()}봉 평균` : ''}
                </> : null}
              </span>
              <div className="candle-ma-grid">
                {selectedReadings.map((reading) => (
                  <span key={reading.key} style={{ color: reading.color }} title="현재봉·이전 2봉의 고정 각도 · 1봉당 1% 상승=45° · 확대/축소와 무관">{reading.label} {signedPercent(reading.deviation)} <em>({reading.angle === null ? '—' : `${reading.angle >= 0 ? '+' : ''}${reading.angle.toFixed(1)}°`})</em></span>
                ))}
                {selectedMaGaps.map((gap) => (
                  <span key={gap.key} className="candle-ma-gap" title="이격률 = (앞쪽 이동평균선 − 뒤쪽 이동평균선) ÷ 뒤쪽 이동평균선 × 100">{gap.label} {signedPrice(gap.difference)} <em>({signedPercent(gap.percent)})</em></span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        {loadingOlder || focusing || switching !== null ? <p className="muted small" role="status">차트 불러오는 중…</p> : null}
        {historyError || focusError ? <p className="error" role="alert">{historyError || focusError}</p> : null}
      </section>
    </div>
  );
}
