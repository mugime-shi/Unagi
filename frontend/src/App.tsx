import { useEffect, useRef, useState } from "react";
import { CheapHoursWidget } from "./components/CheapHoursWidget";
import { CostFloor } from "./components/CostFloor";
import { Overview } from "./components/Overview";
import { ForecastAccuracy } from "./components/ForecastAccuracy";
import { GenerationChart } from "./components/GenerationChart";
import { NotificationBell } from "./components/NotificationBell";
import { ThemeToggle } from "./components/ThemeToggle";
import { PriceChart } from "./components/PriceChart";
import { PriceHistory, type TrendsView } from "./components/PriceHistory";
import { PriceIndicator } from "./components/PriceIndicator";
import { ConsumptionSimulator } from "./components/ConsumptionSimulator";
import { SolarSimulator } from "./components/SolarSimulator";
import { UpdateBadge } from "./components/UpdateBadge";
import { RefreshProvider } from "./hooks/RefreshProvider";
import { useBalancing } from "./hooks/useBalancing";
import { useDatePrices } from "./hooks/useDatePrices";
import { useForecast } from "./hooks/useForecast";
import { useGeneration } from "./hooks/useGeneration";
import { useGenerationDate } from "./hooks/useGenerationDate";
import { useRetrospective } from "./hooks/useRetrospective";
import { usePrices } from "./hooks/usePrices";
import { useWeeklyForecast } from "./hooks/useWeeklyForecast";
import { WeeklySummary } from "./components/WeeklySummary";
import { TodaysDrivers } from "./components/TodaysDrivers";
import { ShapNarrative } from "./components/ShapNarrative";
import { dateWithWeekday, formatPrice, PRICE_UNIT } from "./utils/formatters";
import { addDaysISO, stockholmDateISO } from "./utils/stockholmDate";
import { useFirstWaveDone } from "./hooks/useFirstWaveDone";
import { trackEngagement, trackEvent, trackVisit } from "./utils/track";
import type {
  Area,
  Tab,
  Layer,
  AreaInfo,
  ForecastSlot,
  PricesResponse,
  PriceSummary,
} from "./types/index";

const AREAS: AreaInfo[] = [
  {
    id: "SE1",
    label: "SE1",
    city: "Lule\u00e5",
    cities: "Lule\u00e5, Ume\u00e5, Kiruna",
  },
  {
    id: "SE2",
    label: "SE2",
    city: "Sundsvall",
    cities: "Sundsvall, \u00d6stersund, G\u00e4vle",
  },
  {
    id: "SE3",
    label: "SE3",
    city: "Stockholm",
    cities: "Stockholm, G\u00f6teborg, Uppsala",
  },
  {
    id: "SE4",
    label: "SE4",
    city: "Malm\u00f6",
    cities: "Malm\u00f6, Lund, Helsingborg",
  },
];

function todayISO(): string {
  return stockholmDateISO();
}

function tomorrowISO(): string {
  return addDaysISO(stockholmDateISO(), 1);
}

function weekAheadISO(): string {
  return addDaysISO(stockholmDateISO(), 7);
}

interface LgbmSummary {
  min_sek_kwh: number;
  avg_sek_kwh: number;
  max_sek_kwh: number;
}

interface LgbmForecastLocal {
  slots: ForecastSlot[];
}

export default function App() {
  return (
    <RefreshProvider>
      <AppInner />
    </RefreshProvider>
  );
}

function AppInner() {
  const [layer, setLayer] = useState<Layer>("overview");
  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const [tab, setTab] = useState<Tab>("today");
  const [forecastDate, setForecastDate] = useState<string>(tomorrowISO);
  const [area, setArea] = useState<Area>("SE3");
  // Sub-tab PriceHistory mounts with (Overview's "Trends →" link opens "generation")
  const [trendsView, setTrendsView] = useState<TrendsView>("history");

  const firstWaveDone = useFirstWaveDone();
  useEffect(() => {
    if (firstWaveDone) trackVisit();
  }, [firstWaveDone]);
  useEffect(() => trackEngagement(), []);
  useEffect(() => {
    trackEvent("layer_view", layer);
  }, [layer]);
  useEffect(() => {
    if (layer === "prices") trackEvent("tab_view", tab);
  }, [layer, tab]);
  // Skip the default SE3 on mount; only deliberate zone changes count.
  const areaMounted = useRef(false);
  useEffect(() => {
    if (!areaMounted.current) {
      areaMounted.current = true;
      return;
    }
    trackEvent("area_select", area);
  }, [area]);

  const isTomorrow: boolean = forecastDate === tomorrowISO();
  const isPastDate: boolean = forecastDate < todayISO();
  const isFutureDate: boolean = forecastDate > tomorrowISO();

  // ── Today data ──
  // Only the Prices layer shows these; elsewhere they are second-wave prefetches
  // (after the Overview's own requests) so the Prices tab still opens instantly.
  const todayEnabled = layer === "prices" || firstWaveDone;
  const {
    data: todayData,
    loading: todayLoading,
    error: todayError,
  } = usePrices(todayEnabled ? "today" : null, area);
  const { data: balancing } = useBalancing(
    todayEnabled ? todayISO() : null,
    area,
  );
  const { data: generation } = useGeneration(area, todayEnabled);

  // ── Tomorrow tab data ──
  // Tomorrow prices via usePrices; past dates via useDatePrices
  const {
    data: tomorrowData,
    loading: tomorrowLoading,
    error: tomorrowError,
  } = usePrices(tab === "tomorrow" && isTomorrow ? "tomorrow" : null, area);
  const {
    data: pastData,
    loading: pastLoading,
    error: pastError,
  } = useDatePrices(
    tab === "tomorrow" && !isTomorrow ? forecastDate : null,
    area,
  );

  const { data: forecast } = useForecast(
    tab === "tomorrow" ? forecastDate : null,
    area,
  );
  const { data: retrospective } = useRetrospective(
    tab === "tomorrow" && !isFutureDate ? forecastDate : null,
    area,
  );
  const { data: forecastGeneration } = useGenerationDate(
    tab === "tomorrow" && isPastDate ? forecastDate : null,
    area,
  );

  // Weekly forecast for future dates (d+2 onwards) — only fetch on Tomorrow tab
  const { data: weeklyData, loading: weeklyLoading } = useWeeklyForecast(
    area,
    tab === "tomorrow",
  );

  // SHAP explanations from retrospective (pre-computed by EventBridge cron)
  const shapExplanations = retrospective?.shap_explanations ?? null;

  // Extract LGBM forecast (center line + 80% CI band) from retrospective — tomorrow and past dates
  // Also check for lgbm_d* models (multi-horizon predictions)
  const lgbmRetroModels = retrospective?.models;
  const lgbmRetroKey: string | null | undefined = lgbmRetroModels
    ? (Object.keys(lgbmRetroModels).find(
        (k) => k === "lgbm" || k.startsWith("lgbm_d"),
      ) ?? null)
    : null;
  const lgbmRetroEntries = lgbmRetroKey ? lgbmRetroModels![lgbmRetroKey] : null;
  const lgbmForecast: LgbmForecastLocal | null = lgbmRetroEntries
    ? {
        slots: lgbmRetroEntries.map((p) => ({
          hour: p.hour,
          avg_sek_kwh: p.predicted_sek_kwh,
          low_sek_kwh: p.predicted_low_sek_kwh ?? null,
          high_sek_kwh: p.predicted_high_sek_kwh ?? null,
        })),
      }
    : null;

  // LGBM-based summary for Min/Avg/Max cards (all from point predictions)
  const lgbmSummary: LgbmSummary | null = lgbmForecast?.slots?.length
    ? (() => {
        const avgs: number[] = lgbmForecast.slots
          .map((s) => s.avg_sek_kwh)
          .filter((v): v is number => v != null);
        if (!avgs.length) return null;
        return {
          min_sek_kwh: Math.min(...avgs),
          avg_sek_kwh: avgs.reduce((a, b) => a + b, 0) / avgs.length,
          max_sek_kwh: Math.max(...avgs),
        };
      })()
    : null;

  // For future dates (d+2+), build synthetic price data from weekly forecast
  const weeklyDayData = weeklyData?.days?.find((d) => d.date === forecastDate);
  const futurePriceData: PricesResponse | null =
    isFutureDate && weeklyDayData
      ? {
          date: weeklyDayData.date,
          area,
          count: weeklyDayData.slots.length,
          is_estimate: true,
          published: false,
          prices: weeklyDayData.slots.map((s) => {
            // Convert Stockholm hour to UTC for chart rendering
            const local = new Date(
              `${weeklyDayData.date}T${String(s.hour).padStart(2, "0")}:00:00`,
            );
            const sthlm = new Date(
              local.toLocaleString("en-US", { timeZone: "Europe/Stockholm" }),
            );
            const utcBase = new Date(
              local.getTime() + (local.getTime() - sthlm.getTime()),
            );
            return {
              timestamp_utc: utcBase.toISOString().replace("Z", "+00:00"),
              price_sek_kwh: s.avg_sek_kwh ?? 0,
              price_eur_mwh: (s.avg_sek_kwh ?? 0) * 100,
            };
          }),
          summary: {
            min_sek_kwh: weeklyDayData.daily_low,
            avg_sek_kwh: weeklyDayData.daily_avg,
            max_sek_kwh: weeklyDayData.daily_high,
          },
        }
      : null;

  // Build synthetic lgbmForecast from weekly slots (for d+2+ CI band)
  const futureLgbmForecast: LgbmForecastLocal | null =
    isFutureDate && weeklyDayData
      ? {
          slots: weeklyDayData.slots.map((s) => ({
            hour: s.hour,
            avg_sek_kwh: s.avg_sek_kwh,
            low_sek_kwh: s.low_sek_kwh ?? null,
            high_sek_kwh: s.high_sek_kwh ?? null,
          })),
        }
      : null;

  // Resolved forecast tab price data
  const forecastPriceData: PricesResponse | null | undefined = isFutureDate
    ? futurePriceData
    : isTomorrow
      ? tomorrowData
      : pastData;
  const forecastLoading: boolean = isFutureDate
    ? false
    : isTomorrow
      ? tomorrowLoading
      : pastLoading;
  const forecastError: Error | null =
    isFutureDate && !futurePriceData
      ? null
      : isTomorrow
        ? tomorrowError
        : pastError;

  const areaCity: string = AREAS.find((a) => a.id === area)?.city ?? area;

  return (
    <div className="min-h-screen bg-surface-page text-content-primary flex flex-col">
      {/* Header — Marine Blue (light) / Deep Sea (dark). Always dark-toned so the white-text logo stays readable. */}
      <header className="sticky top-0 z-50 bg-sky-700 dark:bg-sea-950 border-b border-sky-800 dark:border-sea-800 px-4 sm:px-6 py-2 sm:py-3">
        {/* Row 1: logo + caption (desktop) + nav (desktop) + utility icons */}
        <div className="flex items-center gap-3">
          <img
            src="/logo/unagi_log.png"
            alt="Unagi"
            className="h-9 sm:h-12 w-auto -my-1 shrink-0"
          />
          <span className="font-display hidden sm:inline text-[13px] italic text-white/60 tracking-wide self-end mb-0">
            Catch an E[el] for now and then.
          </span>

          {/* Layer selector — desktop only */}
          <nav className="ml-auto hidden sm:flex gap-1">
            {(
              [
                { id: "overview" as const, label: "Overview" },
                { id: "prices" as const, label: "Prices" },
                { id: "cost" as const, label: "Cost" },
                { id: "simulators" as const, label: "Simulators" },
              ] satisfies { id: Layer; label: string }[]
            ).map(({ id, label }) => (
              <button
                key={id}
                onClick={() => setLayer(id)}
                className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${
                  layer === id
                    ? "bg-sky-500 dark:bg-sea-700 text-white"
                    : "text-white/55 hover:text-white/90"
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="ml-auto sm:ml-0 flex items-center gap-1">
            <ThemeToggle />
            <NotificationBell area={area} />
            {/* Hamburger — mobile only */}
            <button
              onClick={() => setMenuOpen((v) => !v)}
              className="sm:hidden p-1.5 rounded-lg text-white/70 hover:text-white transition-colors"
              aria-label="Menu"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="w-5 h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M4 6h16M4 12h16M4 18h16"
                />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {/* Mobile slide-in drawer (right side) */}
      {menuOpen && (
        <>
          {/* Backdrop */}
          <div
            className="sm:hidden fixed inset-0 bg-black/50 z-40"
            onClick={() => setMenuOpen(false)}
          />
          {/* Panel */}
          <div className="sm:hidden fixed top-0 right-0 h-full w-56 z-50 bg-sea-900 dark:bg-sea-950 border-l border-sea-700 dark:border-sea-800 shadow-2xl flex flex-col pt-16 px-4 gap-1 animate-[slideIn_150ms_ease-out]">
            {/* Close button */}
            <button
              onClick={() => setMenuOpen(false)}
              className="absolute top-4 right-4 p-1.5 rounded-lg text-white/70 hover:text-white transition-colors"
              aria-label="Close menu"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="w-5 h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
            {(
              [
                { id: "overview" as const, label: "Overview" },
                { id: "prices" as const, label: "Prices" },
                { id: "cost" as const, label: "Cost" },
                { id: "simulators" as const, label: "Simulators" },
              ] satisfies { id: Layer; label: string }[]
            ).map(({ id, label }) => (
              <button
                key={id}
                onClick={() => {
                  setLayer(id);
                  setMenuOpen(false);
                }}
                className={`w-full text-left px-4 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                  layer === id
                    ? "bg-sea-700 dark:bg-sea-800 text-white"
                    : "text-white/70 hover:bg-sea-800/50 dark:hover:bg-sea-800/70"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}

      <main className="w-full max-w-4xl mx-auto px-4 py-6 space-y-4 flex-1">
        {/* ── Layer 0: Overview (default) ── */}
        {layer === "overview" && (
          <Overview
            onZoneClick={(zone) => {
              setArea(zone);
              setTab("today");
              setLayer("prices");
            }}
            onDateSelect={(date) => {
              setForecastDate(date);
              setTab("tomorrow");
              setLayer("prices");
            }}
            onOpenTrends={() => {
              setTrendsView("generation");
              setTab("trends");
              setLayer("prices");
            }}
          />
        )}

        {/* ── Layer 1: Prices ── */}
        {layer === "prices" && (
          <>
            <div className="flex flex-col sm:flex-row gap-1 sm:gap-4 sm:items-start sm:justify-between">
              <h1 className="text-lg font-semibold text-content-primary">
                Spot Prices
              </h1>
              <UpdateBadge />
            </div>
            {/* Tab selector */}
            <div className="flex flex-wrap gap-2 items-center">
              {(
                [
                  { id: "today" as const, label: "Today" },
                  { id: "tomorrow" as const, label: "Tomorrow" },
                  { id: "trends" as const, label: "Trends" },
                ] satisfies { id: Tab; label: string }[]
              ).map(({ id, label }) => (
                <button
                  key={id}
                  onClick={() => {
                    setTab(id);
                    setTrendsView("history");
                  }}
                  className={`px-4 py-1.5 rounded-full text-sm font-medium transition-colors ${
                    tab === id
                      ? "bg-sky-600 text-white"
                      : "bg-surface-secondary text-content-secondary hover:bg-surface-tertiary"
                  }`}
                >
                  {label}
                </button>
              ))}

              {/* Tomorrow tab: date navigation */}
              {tab === "tomorrow" && (
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => {
                      setForecastDate(addDaysISO(forecastDate, -1));
                    }}
                    className="px-2 py-1 rounded-lg bg-surface-secondary text-content-secondary hover:text-content-primary hover:bg-surface-tertiary transition-colors text-sm"
                  >
                    &larr;
                  </button>
                  <div className="relative">
                    <input
                      type="date"
                      value={forecastDate}
                      max={weekAheadISO()}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setForecastDate(e.target.value)
                      }
                      className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
                    />
                    <div className="bg-surface-secondary border border-surface-tertiary rounded-lg px-3 py-1 text-sm text-content-primary pointer-events-none flex items-center gap-2">
                      <span>
                        {forecastDate}{" "}
                        <span className="text-content-muted">
                          (
                          {new Date(
                            forecastDate + "T12:00:00",
                          ).toLocaleDateString("en-SE", { weekday: "short" })}
                          )
                        </span>
                      </span>
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="w-4 h-4 text-content-muted shrink-0"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.5}
                          d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                        />
                      </svg>
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      const next = addDaysISO(forecastDate, 1);
                      if (next <= weekAheadISO()) setForecastDate(next);
                    }}
                    disabled={forecastDate >= weekAheadISO()}
                    className="px-2 py-1 rounded-lg bg-surface-secondary text-content-secondary hover:text-content-primary hover:bg-surface-tertiary transition-colors text-sm disabled:opacity-30 disabled:pointer-events-none"
                  >
                    &rarr;
                  </button>
                </div>
              )}
            </div>

            {/* Area selector — below tabs */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex gap-1">
                {AREAS.map(({ id, label, cities }) => (
                  <button
                    key={id}
                    title={`${id}: ${cities}`}
                    onClick={() => setArea(id)}
                    className={`px-2 py-0.5 rounded text-xs font-medium transition-colors ${
                      area === id
                        ? "bg-sky-600 text-white"
                        : "text-content-muted hover:text-content-primary border border-surface-tertiary"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="text-content-muted text-sm whitespace-nowrap">
                · {areaCity}
              </span>
            </div>

            {/* ── Today tab ── */}
            {tab === "today" && (
              <>
                {todayLoading && !todayData && (
                  <div className="animate-pulse space-y-4">
                    {/* PriceIndicator skeleton */}
                    <div className="bg-surface-primary rounded-2xl p-4 flex items-center gap-4">
                      <div className="h-10 bg-surface-tertiary rounded w-24" />
                      <div className="h-4 bg-surface-tertiary rounded w-32" />
                    </div>
                    {/* Chart skeleton */}
                    <div className="bg-surface-primary rounded-2xl p-4">
                      <div className="flex items-center justify-between mb-4">
                        <div className="h-4 bg-surface-tertiary rounded w-40" />
                        <div className="h-3 bg-surface-tertiary rounded w-12" />
                      </div>
                      <div className="h-[260px] bg-surface-secondary rounded-xl" />
                    </div>
                    {/* Summary cards skeleton */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      {[0, 1, 2, 3].map((i) => (
                        <div
                          key={i}
                          className="bg-surface-primary rounded-xl py-3 px-4 space-y-2"
                        >
                          <div className="h-3 bg-surface-tertiary rounded w-16 mx-auto" />
                          <div className="h-6 bg-surface-tertiary rounded w-12 mx-auto" />
                          <div className="h-3 bg-surface-tertiary rounded w-10 mx-auto" />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {todayError && (
                  <p className="text-red-500 text-sm">
                    Failed to load prices: {todayError.message}
                  </p>
                )}

                {todayData && (
                  <>
                    <PriceIndicator prices={todayData.prices} />

                    {/* Price + Generation visual group */}
                    <div className="space-y-2">
                      <div className="bg-surface-primary rounded-2xl p-4">
                        <div className="flex items-center justify-between mb-4">
                          <div>
                            <h2 className="text-sm font-medium text-content-primary">
                              Spot price
                              <span className="text-content-muted ml-1.5">
                                {dateWithWeekday(todayData.date)} ·{" "}
                                {todayData.count} slots
                              </span>
                            </h2>
                            {balancing && (
                              <p className="text-xs text-content-muted mt-0.5">
                                + Imbalance prices (eSett EXP14) ·{" "}
                                {balancing.count} pts
                              </p>
                            )}
                          </div>
                        </div>
                        <PriceChart
                          prices={todayData.prices}
                          isEstimate={todayData.is_estimate}
                          balancing={balancing}
                          showNowMarker={true}
                        />

                        {/* Min / Avg / Monthly / Max — directly under chart */}
                        <div className="grid grid-cols-4 gap-3 text-center mt-4">
                          {(
                            [
                              {
                                label: "Min",
                                value: todayData.summary.min_sek_kwh,
                              },
                              {
                                label: "Avg",
                                value: todayData.summary.avg_sek_kwh,
                              },
                              {
                                label: "Monthly avg",
                                value: todayData.summary.month_avg_sek_kwh,
                              },
                              {
                                label: "Max",
                                value: todayData.summary.max_sek_kwh,
                              },
                            ] as {
                              label: string;
                              value: number | null | undefined;
                            }[]
                          ).map(({ label, value }) => (
                            <div
                              key={label}
                              className="bg-surface-secondary rounded-xl py-3"
                            >
                              <p className="text-xs text-content-muted mb-1">
                                {label}
                              </p>
                              <p className="text-lg font-semibold">
                                {value != null ? formatPrice(value) : "\u2014"}
                              </p>
                              <p className="text-[10px] text-content-faint">
                                {PRICE_UNIT}
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>

                      {(generation?.time_series?.length ?? 0) > 0 && (
                        <GenerationChart
                          generation={generation}
                          prices={todayData.prices}
                        />
                      )}
                    </div>

                    <TodaysDrivers prices={todayData.prices} />

                    <CheapHoursWidget date={todayISO()} area={area} />
                  </>
                )}
              </>
            )}

            {/* ── Tomorrow tab ── */}
            {tab === "tomorrow" && (
              <>
                {forecastLoading && !forecastPriceData && (
                  <div className="animate-pulse space-y-4">
                    <div className="bg-surface-primary rounded-2xl p-4">
                      <div className="flex items-center justify-between mb-4">
                        <div className="h-4 bg-surface-tertiary rounded w-36" />
                        <div className="h-3 bg-surface-tertiary rounded w-16" />
                      </div>
                      <div className="h-[260px] bg-surface-secondary rounded-xl" />
                    </div>
                    <div className="grid grid-cols-3 gap-3">
                      {[0, 1, 2].map((i) => (
                        <div
                          key={i}
                          className="bg-surface-primary rounded-xl py-3 px-4 space-y-2"
                        >
                          <div className="h-3 bg-surface-tertiary rounded w-12 mx-auto" />
                          <div className="h-6 bg-surface-tertiary rounded w-14 mx-auto" />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {forecastError && !isFutureDate && (
                  <p className="text-red-500 text-sm">
                    Failed to load prices: {forecastError.message}
                  </p>
                )}

                {forecastPriceData && (
                  <>
                    {/* Unpublished banner */}
                    {isTomorrow &&
                      forecastPriceData.is_estimate &&
                      forecastPriceData.published === false && (
                        <p className="text-yellow-600 dark:text-yellow-400 text-xs text-center bg-yellow-400/10 rounded-lg py-2 px-3">
                          Tomorrow&apos;s prices are typically published after
                          13:00
                        </p>
                      )}

                    <div className="bg-surface-primary rounded-2xl p-4">
                      <div className="flex items-center justify-between mb-4">
                        <div>
                          <h2 className="text-sm font-medium text-content-primary">
                            {isTomorrow ? "Forecast" : "Spot price"}
                            <span className="text-content-muted ml-1.5">
                              {dateWithWeekday(forecastPriceData.date)} ·{" "}
                              {forecastPriceData.count} slots
                            </span>
                          </h2>
                          {retrospective?.models &&
                            Object.keys(retrospective.models).length > 0 && (
                              <p className="text-xs text-content-muted mt-0.5">
                                + Forecast predictions overlay
                              </p>
                            )}
                        </div>
                      </div>
                      <PriceChart
                        prices={forecastPriceData.prices}
                        isEstimate={forecastPriceData.is_estimate}
                        forecast={forecast}
                        lgbmForecast={
                          isFutureDate ? futureLgbmForecast : lgbmForecast
                        }
                        retrospective={retrospective}
                        shapExplanations={
                          isFutureDate ? null : shapExplanations
                        }
                        defaultShowLgbm={true}
                        defaultShowWeekdayAvg={false}
                        predictedAt={
                          isTomorrow ? retrospective?.predicted_at : null
                        }
                        showNowMarker={false}
                      />

                      {!isFutureDate && shapExplanations && (
                        <div className="mt-2">
                          <ShapNarrative
                            shap={shapExplanations}
                            dateLabel={isTomorrow ? "tomorrow" : forecastDate}
                          />
                        </div>
                      )}

                      {/* Summary cards — directly under chart */}
                      {(() => {
                        const isUnpublished: boolean =
                          forecastPriceData.is_estimate &&
                          forecastPriceData.published === false;
                        const primarySummary: PriceSummary =
                          isUnpublished && lgbmSummary
                            ? lgbmSummary
                            : forecastPriceData.summary;
                        const isLgbmPrimary: boolean =
                          isUnpublished && lgbmSummary != null;
                        const showLgbmComparison: boolean =
                          !isUnpublished && lgbmSummary != null;
                        return (
                          <div className="grid grid-cols-3 gap-3 text-center mt-4">
                            {(
                              [
                                {
                                  label: "Min",
                                  primary: primarySummary.min_sek_kwh,
                                  lgbm: lgbmSummary?.min_sek_kwh,
                                },
                                {
                                  label: "Avg",
                                  primary: primarySummary.avg_sek_kwh,
                                  lgbm: lgbmSummary?.avg_sek_kwh,
                                },
                                {
                                  label: "Max",
                                  primary: primarySummary.max_sek_kwh,
                                  lgbm: lgbmSummary?.max_sek_kwh,
                                },
                              ] as {
                                label: string;
                                primary: number | null | undefined;
                                lgbm: number | undefined;
                              }[]
                            ).map(({ label, primary, lgbm }) => (
                              <div
                                key={label}
                                className="bg-surface-secondary rounded-xl py-3"
                              >
                                <p className="text-xs text-content-muted mb-1">
                                  {label}
                                </p>
                                <p
                                  className={`text-lg font-semibold ${isLgbmPrimary ? "text-amber-600 dark:text-amber-400" : "text-content-primary"}`}
                                >
                                  {primary != null
                                    ? formatPrice(primary)
                                    : "\u2014"}
                                </p>
                                <p className="text-[10px] text-content-faint">
                                  {PRICE_UNIT}
                                </p>
                                {isLgbmPrimary && (
                                  <p className="text-xs text-amber-600/80 dark:text-amber-500/60 mt-0.5">
                                    LGBM forecast
                                  </p>
                                )}
                                {showLgbmComparison && lgbm != null && (
                                  <p className="text-xs text-amber-600 dark:text-amber-400/80 mt-0.5">
                                    LGBM {formatPrice(lgbm)}
                                  </p>
                                )}
                              </div>
                            ))}
                          </div>
                        );
                      })()}
                    </div>

                    {/* Generation mix — past dates only */}
                    {(forecastGeneration?.time_series?.length ?? 0) > 0 && (
                      <GenerationChart
                        generation={forecastGeneration}
                        prices={forecastPriceData.prices}
                      />
                    )}

                    {/* Weekly forecast */}
                    <WeeklySummary
                      area={area}
                      data={weeklyData}
                      loading={weeklyLoading}
                      onDateSelect={(d: string) => {
                        trackEvent("action", "weekly_day_select");
                        setTab("tomorrow");
                        setForecastDate(d);
                      }}
                    />

                    {/* Forecast accuracy — cumulative 30-day MAE */}
                    <ForecastAccuracy area={area} />

                    {/* Per-date accuracy — past dates only */}
                    {isPastDate &&
                      retrospective?.models &&
                      Object.keys(retrospective.models).length > 0 && (
                        <div className="bg-surface-primary rounded-xl p-4">
                          <h3 className="text-xs text-content-muted mb-3">
                            Prediction accuracy — {forecastPriceData.date}
                          </h3>
                          <div className="space-y-2">
                            {Object.entries(retrospective.models)
                              .map(([model, entries]) => {
                                const pairs = entries.filter(
                                  (e) =>
                                    e.predicted_sek_kwh != null &&
                                    e.actual_sek_kwh != null,
                                );
                                const mae: number =
                                  pairs.length > 0
                                    ? pairs.reduce(
                                        (s, e) =>
                                          s +
                                          Math.abs(
                                            (e.predicted_sek_kwh ?? 0) -
                                              (e.actual_sek_kwh ?? 0),
                                          ),
                                        0,
                                      ) / pairs.length
                                    : Infinity;
                                return { model, pairs, mae };
                              })
                              .filter(({ pairs }) => pairs.length > 0)
                              .sort((a, b) => a.mae - b.mae)
                              .map(({ model, pairs, mae }) => (
                                <div
                                  key={model}
                                  className="flex items-center justify-between px-3 py-2 rounded-lg bg-surface-secondary"
                                >
                                  <span className="text-sm font-medium text-content-primary">
                                    {model === "same_weekday_avg"
                                      ? "Weekday Avg"
                                      : model.toUpperCase()}
                                  </span>
                                  <span className="text-sm text-content-primary">
                                    MAE {formatPrice(mae, 1)} {PRICE_UNIT} ·{" "}
                                    {pairs.length} hrs
                                  </span>
                                </div>
                              ))}
                          </div>
                        </div>
                      )}
                  </>
                )}

                {!forecastLoading && !forecastError && !forecastPriceData && (
                  <p className="text-content-muted text-sm text-center py-8">
                    No price data available for this date
                  </p>
                )}
              </>
            )}
            {/* ── Trends tab ── */}
            {tab === "trends" && (
              <PriceHistory area={area} initialView={trendsView} />
            )}
          </>
        )}

        {/* ── Cost Floor ── */}
        {layer === "cost" && (
          <>
            <div className="flex flex-col sm:flex-row gap-1 sm:gap-4 sm:items-start sm:justify-between">
              <h1 className="text-lg font-semibold text-content-primary">
                Electricity Cost Breakdown
              </h1>
              <UpdateBadge />
            </div>
            {/* Area selector */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex gap-1">
                {AREAS.map(({ id, label, cities }) => (
                  <button
                    key={id}
                    title={`${id}: ${cities}`}
                    onClick={() => setArea(id)}
                    className={`px-2 py-0.5 rounded text-xs font-medium transition-colors ${
                      area === id
                        ? "bg-sky-600 text-white"
                        : "text-content-muted hover:text-content-primary border border-surface-tertiary"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="text-content-muted text-sm whitespace-nowrap">
                · {areaCity}
              </span>
            </div>
            <CostFloor area={area} />
          </>
        )}

        {/* ── Simulators ── */}
        {layer === "simulators" && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row gap-1 sm:gap-4 sm:items-start sm:justify-between">
              <h1 className="text-lg font-semibold text-content-primary">
                Savings Simulators
              </h1>
              <UpdateBadge />
            </div>
            <ConsumptionSimulator />
            <SolarSimulator />
          </div>
        )}
      </main>

      <footer className="border-t border-surface-tertiary px-4 sm:px-6 py-4 text-right">
        <span className="text-[11px] text-content-muted italic">
          A state of total awareness...{" "}
          <a
            href="/about"
            className="text-xs font-bold underline hover:text-content-secondary transition-colors"
            title="About Unagi — data sources, method, contact"
          >
            Unagi
          </a>
          .
        </span>
      </footer>
    </div>
  );
}
