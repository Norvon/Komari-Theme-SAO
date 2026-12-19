import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import UplotReact from "uplot-react";
import type uPlot from "uplot";
import { Eye, EyeOff, RefreshCw } from "lucide-react";
import { usePingRecords, usePingRecordStats, usePublicPingTasks } from "@/hooks/useRecords";
import { historyRequestErrorMessage } from "@/services/requestErrors";
import { InstancePanel, InstanceChartLoading } from "./InstancePanel";
import {
  buildChartTooltipHooks,
  colorForSeries,
  createTimeAxisFormatter,
  getAxisColors,
  toChartSeconds,
  useResponsiveChartSize,
  type ChartTooltipState,
} from "./chartShared";
import { ChartTooltip, SwitchToggle } from "./ChartParts";
import {
  cutPeakValues,
  detectTypicalIntervalSeconds,
  downsampleAligned,
  insertMetricGapSentinels,
  smoothByCount,
} from "./chartData";
import { latencyHeatColor, lossHeatColor } from "@/utils/metricTone";
import { trimFixed } from "@/utils/format";
import { historyChartRangeSeconds, historyCoverageLabel } from "@/utils/historyRange";
import { reconcilePingMetricStats, resolvePingChartInterval, resolvePingLossPercent, resolvePingSampleCounts } from "@/utils/pingMetrics";
import { usePreferences } from "@/hooks/usePreferences";
import type { PingRecord, PingTaskStats } from "@/types/komari";
import type { TimedMetricPoint } from "./chartData";
import { HISTORY_HOUR_MS, type PingHistoryWindow } from "@/utils/pingHistoryWindow";
import { PingTimeNavigator } from "./PingTimeNavigator";
import { pingNavigationPlugin, type PingChartNavigation } from "./pingNavigation";

interface WeightedLatency {
  value: number;
  weight: number;
}

function valueAtWeightedIndex(sorted: WeightedLatency[], index: number) {
  let offset = 0;
  for (const sample of sorted) {
    offset += sample.weight;
    if (index < offset) return sample.value;
  }
  return sorted[sorted.length - 1]?.value ?? null;
}

function percentileFromWeighted(sorted: WeightedLatency[], ratio: number) {
  const total = sorted.reduce((sum, sample) => sum + sample.weight, 0);
  if (total <= 0) return null;
  const index = (total - 1) * ratio;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const lowerValue = valueAtWeightedIndex(sorted, lower);
  const upperValue = valueAtWeightedIndex(sorted, upper);
  if (lowerValue == null || upperValue == null) return null;
  if (lower === upper) return lowerValue;
  const weight = index - lower;
  return lowerValue + (upperValue - lowerValue) * weight;
}

export function summarizePingRecords(records: PingRecord[]) {
  const samples = records.map((record) => ({
    record,
    ...resolvePingSampleCounts(record),
  }));
  const valid = samples
    .filter(({ record, valid: count }) => record.value >= 0 && count > 0)
    .map(({ record, valid: count }) => ({ value: record.value, weight: count }))
    .sort((a, b) => a.value - b.value);
  const total = samples.reduce((sum, sample) => sum + sample.total, 0);
  const lost = samples.reduce((sum, sample) => sum + sample.lost, 0);
  const validCount = valid.reduce((sum, sample) => sum + sample.weight, 0);

  let latest: number | null = null;
  for (let index = samples.length - 1; index >= 0; index -= 1) {
    const { record, valid: count } = samples[index];
    if (record.value >= 0 && count > 0) {
      latest = record.value;
      break;
    }
  }

  return {
    latest,
    avg:
      validCount > 0
        ? valid.reduce((sum, sample) => sum + sample.value * sample.weight, 0) / validCount
        : null,
    min: valid[0]?.value ?? null,
    max: valid[valid.length - 1]?.value ?? null,
    p50: percentileFromWeighted(valid, 0.5),
    p99: percentileFromWeighted(valid, 0.99),
    total,
    lost,
    loss: total > 0 ? (lost / total) * 100 : 0,
  };
}

const EMPTY_PING_STATS: PingTaskStats[] = [];
const MAX_RENDER_POINTS = 160;
// 1 即关闭平滑(smoothByCount 对 <=1 原样返回);保留常量便于调参,非削峰模式当前不平滑。
const SMOOTH_WINDOW_POINTS = 1;
const SMOOTH_WINDOW_POINTS_PEAK = 13;
const PLOT_TOP = 28;
const PLOT_GAP = 8;
const TIME_AXIS_HEIGHT = 36;

// 两侧都是断点时折线没有线段可画，给孤立样本单独画点。错相采样不算断点。
function isolatedSampleIndices(series: uPlot.AlignedData[number]) {
  const indices: number[] = [];
  let start = -1;
  let count = 0;
  for (let i = 0; i <= series.length; i += 1) {
    if (i === series.length || series[i] === null) {
      if (count === 1) indices.push(start);
      count = 0;
    } else if (series[i] !== undefined) {
      start = i;
      count += 1;
    }
  }
  return indices.length ? indices : null;
}

export function PingChart({
  uuid,
  hours,
  active = true,
  range,
  navigation,
}: {
  uuid: string;
  hours: number;
  active?: boolean;
  range?: PingHistoryWindow;
  navigation?: PingChartNavigation;
}) {
  const {
    data,
    error,
    isError,
    isFetching,
    isLoading,
    isPlaceholderData,
    refetch: refetchRecords,
  } = usePingRecords(uuid, hours, active, range);
  const auxiliaryEnabled = active && Boolean(uuid);
  const { data: serverStats, refetch: refetchStats } = usePingRecordStats(uuid, hours, auxiliaryEnabled, range);
  const { data: publicTasks, refetch: refetchTasks } = usePublicPingTasks(auxiliaryEnabled && Boolean(data?.records.length));
  const dataMatchesWindow = !range || (data?.rangeStartMs === range.startMs && data?.rangeEndMs === range.endMs);
  const pingStats = useMemo(
    () => reconcilePingMetricStats((dataMatchesWindow ? serverStats : undefined) ?? data?.stats ?? EMPTY_PING_STATS, data?.records ?? []),
    [data, dataMatchesWindow, serverStats],
  );
  const { resolvedAppearance } = usePreferences();
  const { w, h, ref: chartSizeRef } = useResponsiveChartSize("wide");
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const navigationEnabled = Boolean(navigation);
  const cursorSyncKey = useId();
  const plots = useRef(new Set<uPlot>());
  const onCreate = useCallback((plot: uPlot) => {
    plots.current.add(plot);
    const window = navigationRef.current?.window;
    if (window) plot.setScale("x", { min: window.startMs / 1000, max: window.endMs / 1000 });
  }, []);
  const onDelete = useCallback((plot: uPlot) => {
    plots.current.delete(plot);
  }, []);
  useEffect(() => {
    if (!navigation) return;
    for (const plot of plots.current) {
      plot.setScale("x", { min: navigation.window.startMs / 1000, max: navigation.window.endMs / 1000 });
    }
  }, [navigation]);
  const [hiddenTasks, setHiddenTasks] = useState<Set<number>>(new Set());
  const [connectNulls, setConnectNulls] = useState(false);
  const [cutPeak, setCutPeak] = useState(false);
  const [tooltip, setTooltip] = useState<ChartTooltipState>({
    show: false,
    left: 0,
    top: 0,
    rows: [],
    time: "",
  });
  const isDark = resolvedAppearance === "dark";
  // 补齐名称时保留曲线里的任务顺序，避免线路颜色跳变。
  const tasks = useMemo(() => {
    const publicById = new Map(publicTasks?.map((task) => [task.id, task] as const));
    const statsById = new Map(pingStats.map((stat) => [stat.taskId, stat] as const));
    return (data?.tasks ?? []).map((task) => {
      const publicTask = publicById.get(task.id);
      const stat = statsById.get(task.id);
      return publicTask ?? {
        ...task,
        name: stat?.name || task.name,
        interval: stat?.interval || task.interval,
      };
    });
  }, [data?.tasks, pingStats, publicTasks]);
  const taskLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      const label = task.name || `任务 #${task.id}`;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return new Map(
      tasks.map((task) => {
        const baseLabel = task.name || `任务 #${task.id}`;
        const label = (counts.get(baseLabel) ?? 0) > 1 ? `${baseLabel} #${task.id}` : baseLabel;
        return [task.id, label] as const;
      }),
    );
  }, [tasks]);
  const taskColors = useMemo(
    () => new Map(tasks.map((task, index) => [task.id, colorForSeries(index, tasks.length)] as const)),
    [tasks],
  );
  const taskIndexById = useMemo(
    () => new Map(tasks.map((task, index) => [task.id, index] as const)),
    [tasks],
  );
  const visibleTasks = useMemo(
    () => tasks.filter((task) => !hiddenTasks.has(task.id)),
    [hiddenTasks, tasks],
  );
  const visibleTaskIds = useMemo(
    () => new Set(visibleTasks.map((task) => task.id)),
    [visibleTasks],
  );

  useEffect(() => {
    setHiddenTasks(new Set());
  }, [uuid]);

  useEffect(() => {
    setHiddenTasks((prev) => {
      const validTaskIds = new Set(tasks.map((task) => task.id));
      const next = new Set([...prev].filter((taskId) => validTaskIds.has(taskId)));
      return next.size === prev.size ? prev : next;
    });
  }, [tasks]);

  // 只依赖 data:切换削峰等开关时不重跑解析/排序。
  const sortedRecords = useMemo(
    () =>
      (data?.records ?? [])
        .map((record) => ({
          record,
          time: toChartSeconds(record.time),
        }))
        .filter(({ time }) => time > 0)
        .sort((left, right) => left.time - right.time),
    [data],
  );

  const chart = useMemo(() => {
    if (!data?.records.length || !tasks.length) return null;
    const pointMap = new Map<number, TimedMetricPoint>();
    const taskKeys = tasks.map((task) => String(task.id));
    const lossKeys = taskKeys.map((key) => `loss:${key}`);
    const taskIntervals = tasks
      .map((task) => task.interval)
      .filter((value): value is number => typeof value === "number" && value > 0);
    const detectedInterval = detectTypicalIntervalSeconds(
      sortedRecords.map(({ time }) => time),
      60,
    );
    const fallbackInterval = resolvePingChartInterval(
      data.intervalSeconds,
      taskIntervals.length > 0 ? Math.min(...taskIntervals) : null,
      detectedInterval,
    );
    const tolerance = Math.min(6, Math.max(0.8, fallbackInterval * 0.25));
    const intervals = new Map<string, number>();
    tasks.forEach((task, index) => {
      const interval = resolvePingChartInterval(data.intervalSeconds, task.interval, fallbackInterval);
      intervals.set(taskKeys[index], interval);
      intervals.set(lossKeys[index], interval);
    });

    // 升序游标把邻近任务采样合并到同一时间锚点，保持 O(n)。
    let lastAnchor = Number.NEGATIVE_INFINITY;
    for (const { record, time } of sortedRecords) {
      const index = taskIndexById.get(record.task_id);
      if (index == null) continue;
      // 只合并不同线路的邻近采样，避免下一次成功覆盖刚刚发生的丢包。
      const previous = pointMap.get(lastAnchor);
      const anchor = time - lastAnchor <= tolerance && previous?.[lossKeys[index]] == null ? lastAnchor : time;
      if (anchor === time) lastAnchor = time;
      const current = pointMap.get(anchor) ?? { time: anchor };
      const loss = resolvePingLossPercent(record);
      current[taskKeys[index]] = record.value >= 0 && loss < 100 ? record.value : null;
      current[lossKeys[index]] = loss;
      pointMap.set(anchor, current);
    }

    let chartPoints = [...pointMap.values()].sort((a, b) => a.time - b.time);
    if (cutPeak && taskKeys.length > 0) {
      chartPoints = cutPeakValues(chartPoints, taskKeys);
    }
    chartPoints = insertMetricGapSentinels(chartPoints, {
      intervals,
      defaultInterval: fallbackInterval,
      matchToleranceRatio: 0.25,
    });
    const times = chartPoints.map((point) => point.time);
    // undefined 表示错相采样，null 表示真实断点。
    const perTask = [...taskKeys, ...lossKeys].map((taskKey) =>
      chartPoints.map((point) => point[taskKey]),
    );

    const reduced = downsampleAligned(
      times,
      perTask,
      navigationEnabled ? 2000 : MAX_RENDER_POINTS,
      !cutPeak,
      // 保留丢包变化两侧的原始值。连续相同的丢包率仍可降采样。
      (index) => lossKeys.some((key) => {
        const loss = chartPoints[index][key];
        return loss != null && loss > 0 &&
          (chartPoints[index - 1]?.[key] !== loss || chartPoints[index + 1]?.[key] !== loss);
      }),
    );
    const smoothed = smoothByCount(
      reduced.perTask.slice(0, tasks.length),
      cutPeak ? SMOOTH_WINDOW_POINTS_PEAK : SMOOTH_WINDOW_POINTS,
    );

    return {
      latency: [reduced.times, ...smoothed] as uPlot.AlignedData,
      loss: [reduced.times, ...reduced.perTask.slice(tasks.length)] as uPlot.AlignedData,
    };
  }, [cutPeak, data, navigationEnabled, sortedRecords, taskIndexById, tasks]);

  const requestedXRange = useMemo(() => navigationEnabled ? null : historyChartRangeSeconds(data), [data, navigationEnabled]);
  const optionHours = navigationEnabled ? 90 * 24 : hours;
  const coverageMeta = useMemo(() => {
    if (!data) return null;
    const taskIntervals = tasks
      .map((task) => task.interval)
      .filter((value) => Number.isFinite(value) && value > 0);
    return {
      rangeStartMs: data.rangeStartMs,
      rangeEndMs: data.rangeEndMs,
      intervalSeconds:
        data.intervalSeconds ??
        (taskIntervals.length > 0 ? Math.min(...taskIntervals) : undefined),
    };
  }, [data, tasks]);
  const coverageLabel = useMemo(() => {
    const times = chart?.latency[0];
    if (!times?.length) return null;
    return historyCoverageLabel(coverageMeta, times[0], times[times.length - 1]);
  }, [chart, coverageMeta]);

  const yRange = useMemo<[number | null, number | null]>(() => {
    if (!chart) return [null, null];
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < tasks.length; index += 1) {
      if (!visibleTaskIds.has(tasks[index].id)) continue;
      const series = chart.latency[index + 1];
      if (!series) continue;
      for (const value of series) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }
    }
    if (min === Number.POSITIVE_INFINITY) return [0, 100];
    if (min === max) {
      const pad = Math.max(5, min * 0.1);
      return [Math.max(0, min - pad), max + pad];
    }
    const pad = Math.max(5, (max - min) * 0.12);
    return [Math.max(0, min - pad), max + pad];
  }, [chart, tasks, visibleTaskIds]);

  const lossMax = useMemo(() => {
    if (!chart) return 1;
    let peak = 0;
    tasks.forEach((task, index) => {
      if (!visibleTaskIds.has(task.id)) return;
      for (const value of chart.loss[index + 1]) {
        if (value != null && value > peak) peak = value;
      }
    });
    return [1, 2, 5, 10, 20, 50, 100].find((limit) => peak <= limit) ?? 100;
  }, [chart, tasks, visibleTaskIds]);

  const baseOptions = useMemo(() => {
    if (!chart) return null;
    const { grid, text } = getAxisColors(isDark);
    // 两张图共享时间列，uPlot 同步游标后只由上图维护一份提示。
    const tooltipHooks = buildChartTooltipHooks({
      dataRef: { current: chart.latency },
      rangeHours: optionHours,
      estimatedWidth: 256,
      setTooltip,
      buildRows: (idx) =>
        visibleTasks
          .map((task) => {
            const taskIndex = taskIndexById.get(task.id) ?? 0;
            const raw = chart.latency[taskIndex + 1]?.[idx];
            return {
              label: taskLabels.get(task.id) ?? `任务 #${task.id}`,
              raw: typeof raw === "number" && Number.isFinite(raw) ? raw : null,
              loss: chart.loss[taskIndex + 1]?.[idx],
              color: taskColors.get(task.id) ?? colorForSeries(taskIndex, tasks.length),
            };
          })
          .sort((a, b) => {
            if (a.raw == null) return b.raw == null ? 0 : 1;
            if (b.raw == null) return -1;
            return b.raw - a.raw;
          })
          .map(({ label, raw, loss, color }) => {
            const latencyText = raw == null ? "—" : `${raw.toFixed(1)} ms`;
            const lossText = loss == null ? "—" : `${trimFixed(loss, 2)}%`;
            return { label, value: `${latencyText} · ${lossText}`, color };
          }),
    });
    const optionsFor = (isLoss: boolean): Omit<uPlot.Options, "width" | "height"> => ({
      padding: [PLOT_TOP, 14, isLoss ? 0 : PLOT_GAP, 2],
      cursor: {
        y: false,
        sync: { key: cursorSyncKey, scales: ["x", null] },
        drag: { x: !navigationEnabled, y: false, setScale: !navigationEnabled },
      },
      plugins: navigationEnabled ? [pingNavigationPlugin(() => navigationRef.current)] : [],
      legend: { show: false },
      scales: {
        x: navigationEnabled
          ? { time: true, auto: false, range: (_plot, min, max) => [
            min ?? navigationRef.current!.window.startMs / 1000,
            max ?? navigationRef.current!.window.endMs / 1000,
          ] }
          : requestedXRange
          ? { time: true, auto: false, range: () => requestedXRange }
          : { time: true },
        y: { auto: false, range: isLoss ? [0, lossMax] : yRange },
      },
      axes: [
        {
          stroke: text,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid, show: isLoss },
          size: isLoss ? TIME_AXIS_HEIGHT : 0,
          values: (plot, splits) => {
            if (!isLoss) return [];
            const window = navigationRef.current?.window;
            const axisHours = window ? (window.endMs - window.startMs) / HISTORY_HOUR_MS : optionHours;
            return createTimeAxisFormatter(axisHours)(plot, splits);
          },
        },
        {
          stroke: text,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid },
          size: 54,
          ...(isLoss && { splits: () => [0, lossMax / 4, lossMax / 2, lossMax * 3 / 4, lossMax] }),
          values: (_self, splits) => splits.map((value) =>
            isLoss ? `${trimFixed(value, 2)}%` : value === 0 ? "" : `${Math.round(value)} ms`,
          ),
        },
      ],
      series: [
        { label: "time" },
        ...tasks.map((task, index) => ({
          label: taskLabels.get(task.id) ?? `任务 #${task.id}`,
          stroke: taskColors.get(task.id) ?? colorForSeries(index, tasks.length),
          width: 1.7,
          spanGaps: !isLoss && connectNulls,
          show: !hiddenTasks.has(task.id),
          points: {
            show: false,
            size: 5,
            filter: isolatedSampleIndices((isLoss ? chart.loss : chart.latency)[index + 1]),
          },
        })),
      ],
      hooks: {
        init: [
          (u) => {
            u.root.setAttribute("role", "img");
            u.root.setAttribute("aria-label", `Ping ${isLoss ? "丢包率" : "延迟"}历史图表，共 ${visibleTasks.length} 条线路`);
            if (!isLoss) {
              u.root.style.setProperty("--ping-cursor-gap", `${PLOT_TOP + PLOT_GAP}px`);
              tooltipHooks.onInit(u);
            }
          },
        ],
        destroy: isLoss ? [] : [(u) => {
          tooltipHooks.onDestroy(u);
          setTooltip((prev) => prev.show ? { ...prev, show: false } : prev);
        }],
        setCursor: isLoss ? [] : [tooltipHooks.onSetCursor],
      },
    });
    return { latency: optionsFor(false), loss: optionsFor(true) };
  }, [chart, connectNulls, cursorSyncKey, hiddenTasks, isDark, lossMax, navigationEnabled, optionHours, requestedXRange, taskColors, taskIndexById, taskLabels, tasks, visibleTasks, yRange]);

  const options = useMemo(() => {
    if (!baseOptions) return null;
    const latencyHeight = h - PLOT_TOP - PLOT_GAP;
    const lossHeight = Math.round(latencyHeight * 35 / 65);
    return {
      latency: { ...baseOptions.latency, width: w, height: h },
      loss: { ...baseOptions.loss, width: w, height: PLOT_TOP + lossHeight + TIME_AXIS_HEIGHT },
    };
  }, [baseOptions, w, h]);

  const taskStats = useMemo(() => {
    const grouped = new Map<number, PingRecord[]>();
    // 复用已按时间升序的 sortedRecords,分组后桶内天然有序,免去逐桶重排序和重复 Date.parse。
    for (const { record } of sortedRecords) {
      const bucket = grouped.get(record.task_id);
      if (bucket) bucket.push(record);
      else grouped.set(record.task_id, [record]);
    }

    const serverStats = new Map(
      pingStats
        .filter((stat) => !stat.client || stat.client === uuid)
        .map((stat) => [stat.taskId, stat] as const),
    );

    return tasks.map((task, index) => {
      const records = grouped.get(task.id) ?? [];
      const server = serverStats.get(task.id);
      // server stats 命中时跳过本地全量统计(排序/分位数不便宜)。
      const fallback = server ? null : summarizePingRecords(records);
      const latest = server ? server.latest : fallback?.latest ?? null;
      const avg = server ? server.avg : fallback?.avg ?? null;
      const min = server ? server.min : fallback?.min ?? null;
      const max = server ? server.max : fallback?.max ?? null;
      const p50 = server ? server.p50 : fallback?.p50 ?? null;
      const p99 = server ? server.p99 : fallback?.p99 ?? null;
      const fallbackVolatility =
        p50 != null && p99 != null
          ? Math.max(0, p99 - p50) / Math.min(50, Math.max(10, p50))
          : null;
      const volatility =
        server && Number.isFinite(server.p99P50Ratio)
          ? server.p99P50Ratio
          : fallbackVolatility;
      const total = server?.total ?? fallback?.total ?? 0;
      const lost = server
        ? Math.max(0, server.total - server.valid)
        : fallback?.lost ?? 0;
      const loss = server?.loss ?? (total > 0 ? fallback?.loss ?? 0 : task.loss);
      return {
        ...task,
        latest,
        avg,
        min,
        max,
        p50,
        p99,
        volatility,
        total,
        lost,
        loss,
        color: taskColors.get(task.id) ?? colorForSeries(index, tasks.length),
      };
    });
  }, [pingStats, sortedRecords, taskColors, tasks, uuid]);

  const refetchAll = () => {
    if (navigation && navigation.window.endMs === navigation.domain.endMs) {
      navigation.onLatest((navigation.window.endMs - navigation.window.startMs) / HISTORY_HOUR_MS);
      return;
    }
    void refetchRecords();
    if (auxiliaryEnabled) {
      void refetchStats();
      if (data?.records.length) void refetchTasks();
    }
  };

  const toggleTask = (taskId: number) => {
    setHiddenTasks((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const toggleAll = () => {
    setHiddenTasks((prev) => (prev.size === 0 ? new Set(tasks.map((task) => task.id)) : new Set()));
  };

  const timeNavigator = navigation ? <PingTimeNavigator navigation={navigation} /> : null;

  if (isLoading && navigation) {
    return (
      <InstancePanel title="Ping 图表">
        <div className="instance-chart-loading" aria-busy>正在加载所选时间范围…</div>
        {timeNavigator}
      </InstancePanel>
    );
  }

  if (isLoading) {
    return <InstanceChartLoading title="Ping 图表" />;
  }

  if (isError && !data?.records.length) {
    return (
      <InstancePanel title="Ping 图表">
        <div className="instance-empty">
          <span>{historyRequestErrorMessage(error, "延迟历史加载失败")}</span>
          <button
            type="button"
            className="instance-toggle-button"
            onClick={refetchAll}
            disabled={isFetching}
            aria-busy={isFetching}
          >
            {isFetching ? "重试中" : "重试"}
          </button>
        </div>
        {timeNavigator}
      </InstancePanel>
    );
  }

  if (!data?.records.length) {
    return (
      <InstancePanel title="Ping 图表">
        <div className="instance-empty">{navigation
          ? navigation.pending || isFetching || !dataMatchesWindow ? "正在加载所选时间范围…" : "所选时间范围暂无延迟记录"
          : "暂无延迟记录"}</div>
        {timeNavigator}
      </InstancePanel>
    );
  }

  return (
    <InstancePanel title="Ping 图表" description={navigation && (navigation.pending || !dataMatchesWindow) ? undefined : coverageLabel ?? undefined}>
      {navigation && (navigation.pending || isPlaceholderData || !dataMatchesWindow) && (
        <p className="instance-ping-window-hint" role="status">正在加载所选时间范围；线路统计暂为上次结果。</p>
      )}
      <div className="instance-ping-toolbar">
        <SwitchToggle
          label="削峰平滑"
          active={cutPeak}
          onToggle={() => setCutPeak((value) => !value)}
          title="只平滑延迟曲线，保留原始丢包率"
        />
        <SwitchToggle
          label="断点连线"
          active={connectNulls}
          onToggle={() => setConnectNulls((value) => !value)}
          title="开启后延迟曲线跨过缺采样和丢包连线。丢包率曲线始终保留缺采样断点。"
        />
        <button type="button" className="instance-toggle-button" onClick={toggleAll}>
          {hiddenTasks.size === 0 ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
          {hiddenTasks.size === 0 ? "隐藏全部" : "显示全部"}
        </button>
        <button
          type="button"
          className="instance-toggle-button"
          onClick={refetchAll}
          disabled={isFetching}
          aria-busy={isFetching}
        >
          <RefreshCw size={14} aria-hidden />
          {isFetching ? "刷新中" : isError ? "刷新失败，重试" : "刷新"}
        </button>
      </div>

      <p className="instance-ping-window-hint">
        {connectNulls
          ? "延迟曲线已跨过缺采样和丢包连线，不能据此判断持续在线。丢包率曲线保留缺采样断点。"
          : "延迟曲线空白表示缺采样或丢包。丢包率曲线空白表示缺采样，100% 表示该时段探测全部失败。"}
      </p>

      <div className="instance-ping-tasks">
        {taskStats.map((task) => {
          const visible = !hiddenTasks.has(task.id);
          return (
            <button
              key={task.id}
              type="button"
              className="instance-ping-task"
              data-visible={visible ? "true" : "false"}
              aria-pressed={visible}
              onClick={() => toggleTask(task.id)}
              style={{ borderColor: visible ? task.color : "var(--border-subtle)" }}
              title={[
                taskLabels.get(task.id) ?? `任务 #${task.id}`,
                `当前 ${task.latest != null ? `${task.latest.toFixed(1)} ms` : "—"} | 均值 ${task.avg != null ? `${task.avg.toFixed(1)} ms` : "—"} | 丢包 ${task.loss.toFixed(1)}%`,
                `p99 ${task.p99 != null ? `${task.p99.toFixed(0)} ms` : "—"} | 抖动 ${task.volatility != null ? task.volatility.toFixed(2) : "—"}`,
                `min ${task.min != null ? `${task.min.toFixed(0)} ms` : "—"} | max ${task.max != null ? `${task.max.toFixed(0)} ms` : "—"} | 样本 ${task.total ?? 0} | 间隔 ${task.interval}s`,
              ].join("\n")}
            >
              <span className="instance-ping-task-dot" style={{ background: task.color }} aria-hidden />
              <span className="instance-ping-task-name">{taskLabels.get(task.id) ?? `任务 #${task.id}`}</span>
              <span
                className="instance-ping-task-primary"
                style={{
                  color:
                    task.latest != null
                      ? latencyHeatColor(task.latest)
                      : "var(--text-tertiary)",
                }}
              >
                {task.latest != null ? `${task.latest.toFixed(1)} ms` : "—"}
              </span>
              <span
                className="instance-ping-task-loss"
                style={{ color: lossHeatColor(task.loss) }}
              >
                {task.loss.toFixed(1)}%
              </span>
            </button>
          );
        })}
      </div>

      <div ref={chartSizeRef} className={`instance-uplot-wrap instance-ping-plots is-large${navigationEnabled ? " is-navigable" : ""}`}>
        {chart && options && visibleTasks.length > 0 ? (
          <>
            {(["latency", "loss"] as const).map((metric) => (
              <div className="instance-ping-plot" key={`${uuid}-${metric}`}>
                <span className="instance-panel-subhead">{metric === "latency" ? "延迟" : "丢包率"}</span>
                <UplotReact
                  options={options[metric]}
                  data={chart[metric]}
                  onCreate={onCreate}
                  onDelete={onDelete}
                />
              </div>
            ))}
            <ChartTooltip tooltip={tooltip} />
          </>
        ) : (
          <div className="instance-empty">当前已隐藏全部线路，点击上方按钮可恢复显示</div>
        )}
      </div>
      {timeNavigator}
    </InstancePanel>
  );
}
