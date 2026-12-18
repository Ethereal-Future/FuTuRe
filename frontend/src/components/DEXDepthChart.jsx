import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';

const DEFAULT_STREAM_PATH = '/api/dex/orderbook/stream';

const COLORS = {
  bid: '#16a34a',
  bidFill: 'rgba(22, 163, 74, 0.18)',
  ask: '#dc2626',
  askFill: 'rgba(220, 38, 38, 0.18)',
  grid: 'rgba(148, 163, 184, 0.18)',
  axis: 'rgba(148, 163, 184, 0.55)',
  text: '#94a3b8',
  crosshair: 'rgba(226, 232, 240, 0.45)',
  tooltipBg: 'rgba(15, 23, 42, 0.94)',
  tooltipBorder: 'rgba(148, 163, 184, 0.35)',
};

const PADDING = { top: 16, right: 16, bottom: 28, left: 56 };

function toNumber(value) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeLevels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry) continue;
    let price;
    let amount;
    if (Array.isArray(entry)) {
      price = toNumber(entry[0]);
      amount = toNumber(entry[1]);
    } else if (typeof entry === 'object') {
      price = toNumber(entry.price ?? entry.p);
      amount = toNumber(entry.amount ?? entry.quantity ?? entry.qty ?? entry.q ?? entry.size);
    }
    if (price === null || amount === null || price <= 0 || amount <= 0) continue;
    out.push({ price, amount });
  }
  return out;
}

function normalizeOrderbook(payload) {
  if (!payload || typeof payload !== 'object') return { bids: [], asks: [] };
  const source = payload.orderbook || payload.data || payload;
  const bids = normalizeLevels(source.bids || source.b || []);
  const asks = normalizeLevels(source.asks || source.a || []);
  return { bids, asks };
}

function buildDepthSeries(levels, side) {
  if (!levels.length) return [];
  const sorted = levels.slice().sort((a, b) => (side === 'bid' ? b.price - a.price : a.price - b.price));
  const series = [];
  let cumulative = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    cumulative += sorted[i].amount;
    series.push({ price: sorted[i].price, amount: sorted[i].amount, cumulative });
  }
  return series;
}

function formatNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(2)}K`;
  if (abs >= 1) return value.toFixed(Math.min(digits, 4));
  return value.toPrecision(4);
}

function formatPrice(value) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toFixed(2);
  if (abs >= 1) return value.toFixed(4);
  return value.toPrecision(6);
}

function computeSlippage(price, referencePrice, side) {
  if (!Number.isFinite(price) || !Number.isFinite(referencePrice) || referencePrice <= 0) return null;
  const diff = side === 'bid' ? referencePrice - price : price - referencePrice;
  return (diff / referencePrice) * 100;
}

export default function DEXDepthChart({
  pair = 'XLM/USDC',
  streamUrl,
  endpoint,
  height = 360,
  className = '',
  style,
  onOrderbookUpdate,
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const stateRef = useRef({
    bids: [],
    asks: [],
    bidSeries: [],
    askSeries: [],
    midPrice: null,
    dirty: true,
    hover: null,
    size: { width: 0, height: 0, dpr: 1 },
    rafId: null,
    lastFrame: 0,
  });

  const [status, setStatus] = useState('connecting');
  const [tooltip, setTooltip] = useState(null);
  const [summary, setSummary] = useState({ bestBid: null, bestAsk: null, spread: null });

  const resolvedUrl = useMemo(() => {
    const base = streamUrl || endpoint || DEFAULT_STREAM_PATH;
    if (!base) return DEFAULT_STREAM_PATH;
    const separator = base.includes('?') ? '&' : '?';
    return `${base}${separator}pair=${encodeURIComponent(pair)}`;
  }, [streamUrl, endpoint, pair]);

  const applyOrderbook = useCallback(
    (payload) => {
      const { bids, asks } = normalizeOrderbook(payload);
      const bidSeries = buildDepthSeries(bids, 'bid');
      const askSeries = buildDepthSeries(asks, 'ask');
      const bestBid = bidSeries.length ? bidSeries[0].price : null;
      const bestAsk = askSeries.length ? askSeries[0].price : null;
      const midPrice =
        bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : bestBid ?? bestAsk ?? null;

      const s = stateRef.current;
      s.bids = bids;
      s.asks = asks;
      s.bidSeries = bidSeries;
      s.askSeries = askSeries;
      s.midPrice = midPrice;
      s.dirty = true;

      setSummary({
        bestBid,
        bestAsk,
        spread: bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null,
      });

      if (typeof onOrderbookUpdate === 'function') {
        onOrderbookUpdate({ bids, asks, bidSeries, askSeries, midPrice });
      }
    },
    [onOrderbookUpdate]
  );

  // SSE subscription with reconnect/backoff
  useEffect(() => {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
      setStatus('unsupported');
      return undefined;
    }

    let source = null;
    let retryTimer = null;
    let attempt = 0;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setStatus(attempt === 0 ? 'connecting' : 'reconnecting');
      try {
        source = new EventSource(resolvedUrl);
      } catch (err) {
        setStatus('error');
        scheduleReconnect();
        return;
      }

      source.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setStatus('open');
      };

      source.onmessage = (event) => {
        if (disposed) return;
        try {
          const data = JSON.parse(event.data);
          applyOrderbook(data);
        } catch (err) {
          // ignore malformed payloads
        }
      };

      const handleNamed = (event) => {
        if (disposed) return;
        try {
          const data = JSON.parse(event.data);
          applyOrderbook(data);
        } catch (err) {
          // ignore malformed payloads
        }
      };

      source.addEventListener('orderbook', handleNamed);
      source.addEventListener('update', handleNamed);

      source.onerror = () => {
        if (disposed) return;
        setStatus('reconnecting');
        if (source) {
          source.close();
          source = null;
        }
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      attempt += 1;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt - 1, 5));
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    connect();

    return () => {
      disposed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      if (source) {
        source.close();
        source = null;
      }
    };
  }, [resolvedUrl, applyOrderbook]);

  // Resize handling
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(0, Math.floor(rect.width));
      const h = Math.max(0, Math.floor(rect.height || height));
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const s = stateRef.current;
      if (s.size.width !== width || s.size.height !== h || s.size.dpr !== dpr) {
        s.size = { width, height: h, dpr };
        s.dirty = true;
      }
    };

    updateSize();

    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateSize);
      observer.observe(container);
    }
    window.addEventListener('resize', updateSize);

    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, [height]);

  // Render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    let disposed = false;

    const draw = () => {
      const s = stateRef.current;
      const { width, height: h, dpr } = s.size;
      if (width <= 0 || h <= 0) return;

      const targetW = Math.floor(width * dpr);
      const targetH = Math.floor(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, h);

      const plotLeft = PADDING.left;
      const plotTop = PADDING.top;
      const plotRight = width - PADDING.right;
      const plotBottom = h - PADDING.bottom;
      const plotW = Math.max(0, plotRight - plotLeft);
      const plotH = Math.max(0, plotBottom - plotTop);

      // Background
      ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
      ctx.fillRect(plotLeft, plotTop, plotW, plotH);

      const bidSeries = s.bidSeries;
      const askSeries = s.askSeries;

      if (!bidSeries.length && !askSeries.length) {
        ctx.fillStyle = COLORS.text;
        ctx.font = '13px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('Waiting for orderbook data…', plotLeft + plotW / 2, plotTop + plotH / 2);
        return;
      }

      // Determine price and cumulative ranges
      let minPrice = Infinity;
      let maxPrice = -Infinity;
      let maxCum = 0;

      for (let i = 0; i < bidSeries.length; i += 1) {
        const p = bidSeries[i].price;
        if (p < minPrice) minPrice = p;
        if (p > maxPrice) maxPrice = p;
        if (bidSeries[i].cumulative > maxCum) maxCum = bidSeries[i].cumulative;
      }
      for (let i = 0; i < askSeries.length; i += 1) {
        const p = askSeries[i].price;
        if (p < minPrice) minPrice = p;
        if (p > maxPrice) maxPrice = p;
        if (askSeries[i].cumulative > maxCum) maxCum = askSeries[i].cumulative;
      }

      if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice) || maxPrice <= minPrice) {
        minPrice = minPrice - 1;
        maxPrice = maxPrice + 1;
      }
      if (maxCum <= 0) maxCum = 1;

      const priceSpan = maxPrice - minPrice;
      const xOf = (price) => plotLeft + ((price - minPrice) / priceSpan) * plotW;
      const yOf = (cum) => plotBottom - (cum / maxCum) * plotH;

      // Grid lines
      ctx.strokeStyle = COLORS.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      const gridRows = 4;
      for (let i = 0; i <= gridRows; i += 1) {
        const y = plotTop + (plotH * i) / gridRows;
        ctx.moveTo(plotLeft, y);
        ctx.lineTo(plotRight, y);
      }
      const gridCols = 5;
      for (let i = 0; i <= gridCols; i += 1) {
        const x = plotLeft + (plotW * i) / gridCols;
        ctx.moveTo(x, plotTop);
        ctx.lineTo(x, plotBottom);
      }
      ctx.stroke();

      // Axis labels
      ctx.fillStyle = COLORS.text;
      ctx.font = '11px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      for (let i = 0; i <= gridRows; i += 1) {
        const y = plotTop + (plotH * i) / gridRows;
        const value = maxCum * (1 - i / gridRows);
        ctx.fillText(formatNumber(value, 2), plotLeft - 8, y);
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let i = 0; i <= gridCols; i += 1) {
        const x = plotLeft + (plotW * i) / gridCols;
        const price = minPrice + (priceSpan * i) / gridCols;
        ctx.fillText(formatPrice(price), x, plotBottom + 8);
      }

      // Draw depth area for a side
      const drawSide = (series, side) => {
        if (!series.length) return;
        const color = side === 'bid' ? COLORS.bid : COLORS.ask;
        const fill = side === 'bid' ? COLORS.bidFill : COLORS.askFill;

        ctx.beginPath();
        // Start at baseline at the first price
        const firstX = xOf(series[0].price);
        ctx.moveTo(firstX, plotBottom);
        for (let i = 0; i < series.length; i += 1) {
          const pt = series[i];
          const x = xOf(pt.price);
          const y = yOf(pt.cumulative);
          ctx.lineTo(x, y);
        }
        // Close down to baseline at last price
        const lastX = xOf(series[series.length - 1].price);
        ctx.lineTo(lastX, plotBottom);
        ctx.closePath();

        ctx.fillStyle = fill;
        ctx.fill();

        // Stroke the top curve
        ctx.beginPath();
        for (let i = 0; i < series.length; i += 1) {
          const pt = series[i];
          const x = xOf(pt.price);
          const y = yOf(pt.cumulative);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
      };

      drawSide(bidSeries, 'bid');
      drawSide(askSeries, 'ask');

      // Mid price line
      if (s.midPrice !== null && Number.isFinite(s.midPrice)) {
        const midX = xOf(s.midPrice);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = COLORS.axis;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(midX, plotTop);
        ctx.lineTo(midX, plotBottom);
        ctx.stroke();
        ctx.restore();
      }

      // Hover crosshair + marker
      const hover = s.hover;
      if (hover && hover.point) {
        const hx = xOf(hover.point.price);
        const hy = yOf(hover.point.cumulative);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = COLORS.crosshair;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, plotTop);
        ctx.lineTo(hx, plotBottom);
        ctx.moveTo(plotLeft, hy);
        ctx.lineTo(plotRight, hy);
        ctx.stroke();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(hx, hy, 4, 0, Math.PI * 2);
        ctx.fillStyle = hover.side === 'bid' ? COLORS.bid : COLORS.ask;
        ctx.fill();
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    };

    const loop = (timestamp) => {
      if (disposed) return;
      const s = stateRef.current;
      // Throttle to ~60fps and only redraw when dirty
      if (s.dirty || timestamp - s.lastFrame >= 16) {
        if (s.dirty) {
          draw();
          s.dirty = false;
          s.lastFrame = timestamp;
        }
      }
      s.rafId = window.requestAnimationFrame(loop);
    };

    stateRef.current.dirty = true;
    stateRef.current.rafId = window.requestAnimationFrame(loop);

    return () => {
      disposed = true;
      const s = stateRef.current;
      if (s.rafId) {
        window.cancelAnimationFrame(s.rafId);
        s.rafId = null;
      }
    };
  }, []);

  // Pointer hit-testing
  const handlePointerMove = useCallback((event) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;

    const s = stateRef.current;
    const { width, height: h } = s.size;
    const plotLeft = PADDING.left;
    const plotTop = PADDING.top;
    const plotRight = width - PADDING.right;
    const plotBottom = h - PADDING.bottom;
    const plotW = Math.max(0, plotRight - plotLeft);
    const plotH = Math.max(0, plotBottom - plotTop);

    if (x < plotLeft || x > plotRight || y < plotTop || y > plotBottom) {
      if (s.hover) {
        s.hover = null;
        s.dirty = true;
        setTooltip(null);
      }
      return;
    }

    const bidSeries = s.bidSeries;
    const askSeries = s.askSeries;
    if (!bidSeries.length && !askSeries.length) return;

    let minPrice = Infinity;
    let maxPrice = -Infinity;
    let maxCum = 0;
    for (let i = 0; i < bidSeries.length; i += 1) {
      const p = bidSeries[i].price;
      if (p < minPrice) minPrice = p;
      if (p > maxPrice) maxPrice = p;
      if (bidSeries[i].cumulative > maxCum) maxCum = bidSeries[i].cumulative;
    }
    for (let i = 0; i < askSeries.length; i += 1) {
      const p = askSeries[i].price;
      if (p < minPrice) minPrice = p;
      if (p > maxPrice) maxPrice = p;
      if (askSeries[i].cumulative > maxCum) maxCum = askSeries[i].cumulative;
    }
    if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice) || maxPrice <= minPrice) return;
    if (maxCum <= 0) maxCum = 1;

    const priceSpan = maxPrice - minPrice;
    const priceAtX = minPrice + ((x - plotLeft) / plotW) * priceSpan;

    // Choose nearest series point by price proximity, preferring the side matching price position
    const pickNearest = (series, side) => {
      if (!series.length) return null;
      let best = null;
      let bestDist = Infinity;
      for (let i = 0; i < series.length; i += 1) {
        const d = Math.abs(series[i].price - priceAtX);
        if (d < bestDist) {
          bestDist = d;
          best = series[i];
        }
      }
      return best ? { point: best, side } : null;
    };

    const bidPick = pickNearest(bidSeries, 'bid');
    const askPick = pickNearest(askSeries, 'ask');

    let chosen = null;
    if (bidPick && askPick) {
      const bidDist = Math.abs(bidPick.point.price - priceAtX);
      const askDist = Math.abs(askPick.point.price - priceAtX);
      chosen = bidDist <= askDist ? bidPick : askPick;
    } else {
      chosen = bidPick || askPick;
    }

    if (!chosen) return;

    const referencePrice = s.midPrice;
    const slippage = computeSlippage(chosen.point.price, referencePrice, chosen.side);

    s.hover = chosen;
    s.dirty = true;

    const pointX = plotLeft + ((chosen.point.price - minPrice) / priceSpan) * plotW;
    const pointY = plotBottom - (chosen.point.cumulative / maxCum) * plotH;

    setTooltip({
      side: chosen.side,
      price: chosen.point.price,
      amount: chosen.point.amount,
      cumulative: chosen.point.cumulative,
      slippage,
      x: pointX,
      y: pointY,
      containerWidth: width,
    });
  }, []);

  const handlePointerLeave = useCallback(() => {
    const s = stateRef.current;
    if (s.hover) {
      s.hover = null;
      s.dirty = true;
    }
    setTooltip(null);
  }, []);

  const statusLabel = useMemo(() => {
    switch (status) {
      case 'open':
        return 'Live';
      case 'connecting':
        return 'Connecting…';
      case 'reconnecting':
        return 'Reconnecting…';
      case 'unsupported':
        return 'SSE unsupported';
      case 'error':
        return 'Stream error';
      default:
        return status;
    }
  }, [status]);

  const statusColor =
    status === 'open' ? '#16a34a' : status === 'reconnecting' || status === 'error' ? '#f59e0b' : '#94a3b8';

  return (
    <div
      ref={containerRef}
      className={className}
      style={{
        position: 'relative',
        width: '100%',
        height,
        ...style,
      }}
    >
      <div
        style={{
          position: 'absolute',
          top: 8,
          right: 12,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 11,
          color: '#cbd5e1',
          background: 'rgba(15, 23, 42, 0.7)',
          padding: '2px 8px',
          borderRadius: 999,
          pointerEvents: 'none',
          zIndex: 2,
        }}
      >
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: statusColor,
            display: 'inline-block',
          }}
        />
        <span>{statusLabel}</span>
      </div>

      <canvas
        ref={canvasRef}
        style={{ width: '100%', height: '100%', display: 'block', cursor: 'crosshair' }}
        onMouseMove={handlePointerMove}
        onMouseLeave={handlePointerLeave}
        role="img"
        aria-label={`Orderbook depth chart for ${pair}`}
      />

      {tooltip && (
        <div
          style={{
            position: 'absolute',
            left: Math.min(Math.max(tooltip.x + 12, 8), Math.max(8, tooltip.containerWidth - 190)),
            top: Math.max(8, tooltip.y - 12),
            background: COLORS.tooltipBg,
            border: `1px solid ${COLORS.tooltipBorder}`,
            borderRadius: 8,
            padding: '8px 10px',
            fontSize: 12,
            lineHeight: 1.5,
            color: '#e2e8f0',
            pointerEvents: 'none',
            zIndex: 3,
            minWidth: 160,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
          }}
        >
          <div
            style={{
              fontWeight: 600,
              marginBottom: 4,
              color: tooltip.side === 'bid' ? COLORS.bid : COLORS.ask,
              textTransform: 'uppercase',
              fontSize: 11,
              letterSpacing: 0.5,
            }}
          >
            {tooltip.side === 'bid' ? 'Bid' : 'Ask'}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ color: COLORS.text }}>Price</span>
            <span>{formatPrice(tooltip.price)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ color: COLORS.text }}>Cumulative</span>
            <span>{formatNumber(tooltip.cumulative)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ color: COLORS.text }}>Slippage</span>
            <span>
              {tooltip.slippage === null ? '—' : `${tooltip.slippage >= 0 ? '+' : ''}${tooltip.slippage.toFixed(3)}%`}
            </span>
          </div>
        </div>
      )}

      <div
        style={{
          position: 'absolute',
          bottom: 6,
          left: 12,
          display: 'flex',
          gap: 12,
          fontSize: 11,
          color: '#94a3b8',
          pointerEvents: 'none',
          zIndex: 2,
        }}
      >
        <span>
          Best Bid: <strong style={{ color: COLORS.bid }}>{summary.bestBid !== null ? formatPrice(summary.bestBid) : '—'}</strong>
        </span>
        <span>
          Best Ask: <strong style={{ color: COLORS.ask }}>{summary.bestAsk !== null ? formatPrice(summary.bestAsk) : '—'}</strong>
        </span>
        <span>
          Spread: <strong style={{ color: '#e2e8f0' }}>{summary.spread !== null ? formatPrice(summary.spread) : '—'}</strong>
        </span>
      </div>
    </div>
  );
}