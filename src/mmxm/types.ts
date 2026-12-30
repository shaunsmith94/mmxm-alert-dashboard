export const PAIRS = ["EUR/USD", "GBP/USD"] as const;
export type Pair = (typeof PAIRS)[number];

/**
 * Pairs that may send live trade alerts and pre-entry heads-ups.
 * GBP/USD is still fetched and analysed live, but only as the SMT confirmation pair for EUR/USD.
 */
export const ALERT_ENABLED_PAIRS: readonly Pair[] = ["EUR/USD"];

export function isAlertEnabledPair(pair: Pair): boolean {
  return ALERT_ENABLED_PAIRS.includes(pair);
}

export const TIMEFRAMES = ["4H", "1H", "15m", "5m", "1m"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export type Session = "Asia" | "London" | "New York" | "London/NY Overlap";
export type Direction = "buy" | "sell";
export type Grade = "A" | "A+" | "A++";
export type CisdMode = "standard" | "early_smt" | "structural";
export type DataSource = "LIVE" | "DEMO";
export type Alignment = "buy" | "sell" | "chop" | "neutral";
export type Roadblock = "clear" | "blocked" | "none";

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Swing {
  index: number;
  time: number;
  price: number;
  kind: "high" | "low";
  range: "ERL" | "IRL";
  equal: boolean;
}

export interface FairValueGap {
  id: string;
  direction: "bullish" | "bearish";
  top: number;
  bottom: number;
  startIndex: number;
  endIndex: number;
  startTime: number;
  inverted: boolean;
  invertedIndex: number | null;
  invertedTime: number | null;
  active: boolean;
}

export interface Equilibrium {
  legStart: number;
  legEnd: number;
  low: number;
  high: number;
  eq: number;
  zone: "discount" | "premium" | "equilibrium";
}

export interface CisdEvent {
  mode: CisdMode;
  direction: Direction;
  sweepIndex: number;
  confirmIndex: number;
  confirmTime: number;
  level: number;
  protectedSwing: number;
  seriesStart: number;
  seriesEnd: number;
}

export interface IrlSweepEvent {
  index: number;
  time: number;
  price: number;
  level: number;
  swingTime: number;
}

export interface MssEvent {
  direction: Direction;
  breakIndex: number;
  level: number;
}

export interface SmtEvent {
  direction: Direction;
  time: number;
  sweepingPair: Pair;
  laggingPair: Pair;
  /** Swing price the lagging pair failed to sweep. */
  level: number;
  kind: "high" | "low";
  /** Timeframe the divergence was detected on (time is that bar's open). */
  timeframe?: "5m" | "15m";
  /** The sweeping pair's own swing price that it took out. */
  sweptLevel?: number;
  /** Sweeping pair's high/low on the divergence bar. */
  sweepExtreme?: number;
  /** Lagging pair's high/low on the divergence bar (it held short of the level). */
  laggingExtreme?: number;
}

export interface TurtleSoup {
  direction: Direction;
  sweepIndex: number;
  level: number;
  intoFvg: boolean;
}

export interface TimeframeState {
  timeframe: Timeframe;
  alignment: Alignment;
  chop: boolean;
  swings: Swing[];
  fvgs: FairValueGap[];
  equilibrium: Equilibrium | null;
  cisd: CisdEvent | null;
  earlySmtCisd: CisdEvent | null;
  structuralCisd: CisdEvent | null;
  mss: MssEvent | null;
  turtleSoup: TurtleSoup | null;
  lastPrice: number;
  lastTime: number;
}

/** The current execution price leg and its 50% equilibrium pullback (all times unix seconds). */
export interface CurrentLeg {
  /** Sweep wick low (BUY) / wick high (SELL) — the start of the leg. */
  start: number;
  /** Displacement extreme reached before the pullback (BUY: highest high, SELL: lowest low). */
  end: number;
  low: number;
  high: number;
  eq: number;
  sweepTime: number;
  /** Candle that printed the displacement extreme before the pullback. */
  peakTime: number;
  /** First candle after the CISD (+ post-CISD IRL sweep) that retraced into the 50% EQ (null: pullback has not happened yet). */
  pullbackTime: number | null;
  /** Pullback candle extreme (BUY: its low, SELL: its high). */
  pullbackPrice: number | null;
}

/** Exact trigger candles/levels the engine used to build a trade plan (all times are unix seconds). */
export interface TradeTrigger {
  timeframe: Timeframe;
  sweep: {
    time: number;
    /** Extreme of the sweep candle (its wick low for buys, wick high for sells). */
    price: number;
    /** The swept liquidity level (swing high/low or SMT extreme). */
    level: number;
    kind: "high" | "low";
    erl: boolean | null;
  };
  deliverySeries: { startTime: number; endTime: number; high: number; low: number; level: number } | null;
  cisd: { time: number; close: number; level: number; mode: CisdMode };
  /** Post-CISD internal range liquidity sweep occurring after CISD and before/at 50% EQ rebalance. */
  irlSweep?: {
    time: number;
    price: number;
    level: number;
    swingTime: number;
  } | null;
  /** Swing price the protected stop loss sits beyond. */
  protectedSwing: number;
  /** SMT divergence aligned with this setup, when evident (EUR/USD vs GBP/USD only). */
  smt: {
    time: number;
    timeframe: "5m" | "15m";
    direction: Direction;
    kind: "high" | "low";
    sweepingPair: Pair;
    laggingPair: Pair;
    /** True when this setup's pair is the lagging (held) pair. */
    thisIsLagging: boolean;
    sweptLevel: number | null;
    sweepExtreme: number | null;
    laggingExtreme: number | null;
    heldLevel: number;
    /** 1m candle on this pair's chart that made the extreme inside the divergence bar. */
    candleTime: number | null;
    candlePrice: number | null;
  } | null;
  fvg: {
    startTime: number;
    middleTime: number;
    endTime: number;
    top: number;
    bottom: number;
    inverted: boolean;
    invertedTime: number | null;
  };
  /**
   * Current 1m execution price leg: sweep wick extreme -> displacement extreme. Its 50% EQ is the
   * level the pullback is validated against (distinct from the 1H dealing-range EQ in htf).
   */
  leg?: CurrentLeg | null;
  htf: {
    bias: Direction;
    h1SweepTime: number | null;
    h1SweepPrice: number | null;
    h1CisdTime: number | null;
    h1CisdLevel: number | null;
    eqHigh: number | null;
    eqLow: number | null;
    eq: number | null;
    zone: "discount" | "premium" | "equilibrium" | null;
    dealingPrice: number;
    m15Note: string | null;
    /** Which timeframe's dealing range validated premium/discount. */
    eqSource: "1H" | "15m" | null;
    /** 1m candle that last traded through the 50% EQ (the rebalance), if inside the 1m data. */
    eqTouchTime: number | null;
  };
}

export interface TradePlan {
  id: string;
  pair: Pair;
  direction: Direction;
  grade: Grade;
  cisdMode: CisdMode;
  session: Session;
  entryLow: number;
  entryHigh: number;
  entry: number;
  stop: number;
  partial: number;
  dol: number;
  rr: number;
  /** RR from entry to Partial TP1. The >= 1:2 gate uses `rr`, which is measured to DOL TP2. */
  partialRr?: number;
  rrOk: boolean;
  rejectedReason: string | null;
  triggerTime: number;
  notes: string[];
  trigger?: TradeTrigger;
  /** Acceptable entry range that still keeps >= 1:2 RR to DOL (see computeEntryRange). */
  acceptableEntryLow?: number;
  acceptableEntryHigh?: number;
  /** BUY: highest acceptable entry. SELL: lowest acceptable entry. */
  doNotChasePrice?: number;
  /** Fixed 1:2 target from the ideal entry midpoint. */
  target2R?: number;
}

export type MarkerRole =
  | "sweep"
  | "smt"
  | "eq"
  | "delivery_series"
  | "cisd"
  | "irl_sweep"
  | "displacement"
  | "fvg_inversion"
  | "entry"
  | "outcome";

export interface SnapshotMarker {
  /** 1-based number shown on the chart and in the legend. */
  n: number;
  role: MarkerRole;
  label: string;
  detail: string;
  time: number;
  price: number;
  position: "above" | "below";
  /** False when the candle fell outside the stored window (still listed in the timeline). */
  onChart: boolean;
}

export type SnapshotLevelKey = "eq" | "entry_low" | "entry_high" | "sl" | "partial" | "runner" | "swept" | "cisd";

export interface SnapshotLevel {
  key: SnapshotLevelKey;
  label: string;
  price: number;
  /** "leg": the current-leg 50% EQ (always on the 1m chart). Absent/"htf": 1H dealing-range EQ (older alerts). */
  scope?: "leg" | "htf";
}

export interface SnapshotZone {
  key: "entry_fvg" | "cisd_series";
  label: string;
  top: number;
  bottom: number;
  startTime: number;
  endTime: number;
}

export interface SnapshotReason {
  title: string;
  detail: string;
}

export interface SnapshotValidation {
  key: "eq" | "htf_eq" | "smt" | "irl_sweep";
  ok: boolean;
  label: string;
  detail: string;
}

export type TradeStatusKey = "awaiting_entry" | "invalidated" | "in_trade" | "tp1_hit" | "tp2_hit" | "sl_hit";

/** Live progress of the alerted trade, derived from the 1m candles printed after the alert. */
export interface TradeStatus {
  state: TradeStatusKey;
  /** Short pill text, e.g. "In trade — active". */
  label: string;
  /** One-line explanation with time & price where relevant. */
  detail: string;
  /** Unix sec of the first post-alert candle that traded into the entry zone. */
  entryHitAt?: number;
  tp1HitAt?: number;
  /** Time/price of the terminal event (SL hit, TP2 hit, or invalidation). */
  outcomeAt?: number;
  outcomePrice?: number;
}

/** Chart + annotation snapshot captured at the moment a verified setup alerts. */
export interface AlertSnapshot {
  version: 1;
  capturedAt: number;
  /** Explicit checks shown as pills above the chart (EQ, IRL sweep, SMT). */
  validations?: SnapshotValidation[];
  pair: Pair;
  direction: Direction;
  timeframe: Timeframe;
  htfContext: string[];
  candles: Candle[];
  markers: SnapshotMarker[];
  levels: SnapshotLevel[];
  zones: SnapshotZone[];
  reasons: SnapshotReason[];
  /** View mode: "live" merges post-alert 1m candles; "snapshot" is the frozen chart at the alert candle. */
  mode?: "live" | "snapshot";
  /** True only when live candles are streaming into this chart right now. */
  isLive?: boolean;
  /** Unix sec the live chart was last updated. */
  liveUpdatedAt?: number;
  /** Number of 1m candles printed since the alert candle (before any visual cap). */
  barsAfterAlert?: number;
  /** Time of the alert candle (last stored snapshot candle). */
  alertCandleTime?: number;
  /** Live trade outcome tracker (live mode on real alerts only). */
  tradeStatus?: TradeStatus;
}

export interface PairScan {
  pair: Pair;
  price: number;
  source: DataSource;
  sourceLabel: string;
  session: Session;
  marketOpen: boolean;
  alignment: Record<Timeframe, Alignment>;
  roadblock: Roadblock;
  roadblockReason: string;
  chop: boolean;
  stayOut: boolean;
  smt: SmtEvent | null;
  preferLagging: boolean;
  setup: TradePlan | null;
  rejected: TradePlan | null;
  /** Pre-entry armed stage (HTF aligned + IRL sweep, 1m entry not yet formed). Never a trade. */
  headsUp?: HeadsUp | null;
  timeframes: Record<Timeframe, TimeframeState>;
  updatedAt: number;
}

/** Pre-entry heads-up: the pair is armed, but there is no 1m entry yet. */
export interface HeadsUp {
  id: string;
  pair: Pair;
  direction: Direction;
  session: Session;
  /** "1H ERL sweep + CISD" or "1H order-flow CISD". */
  biasNote: string;
  h1SweepTime: number | null;
  h1CisdTime: number | null;
  dol: number;
  /** Internal liquidity level that was swept. */
  irlSweepLevel: number;
  /** Extreme price of the sweep candle. */
  irlSweepPrice: number;
  irlSweepTime: number;
  price: number;
}

export interface ChartPayload {
  pair: Pair;
  timeframe: Timeframe;
  source: DataSource;
  candles: Candle[];
  state: TimeframeState;
  setup: TradePlan | null;
}

export interface AlertRecord {
  id: string;
  createdAt: number;
  pair: Pair;
  direction: Direction;
  grade: Grade;
  cisdMode: CisdMode;
  session: Session;
  message: string;
  telegram: "sent" | "skipped" | "failed" | "test";
  setup: TradePlan | null;
  /** Persistent active-setup resolution used by the duplicate filter. */
  resolution?: import("./dedup").SetupResolution;
  /** Saved progress for an unresolved alert, retained after its 1m candles roll out. */
  dedupCheckpoint?: import("./dedup").DedupCheckpoint;
  /** Annotated chart snapshot. Absent on older alerts and manual test alerts. */
  snapshot?: AlertSnapshot;
  /** "oanda-history": test alert built from a real past OANDA setup. "replay": synthetic sample. */
  testKind?: "oanda-history" | "replay";
  /** Unix sec the real historical setup occurred (oanda-history test alerts). */
  occurredAt?: number;
  /** Set on alerts sent in /api/state (snapshot is fetched on demand to keep polling light). */
  hasSnapshot?: boolean;
  /**
   * Option 2 gate: recorded only so the duplicate filter keeps behaving exactly like the verified
   * 2026 backtest (which filtered Option 2 AFTER dedup). Never sent to Telegram, never auto-traded,
   * never shown in alert history.
   */
  suppressedByOption2?: boolean;
  /** Recorded silently because the shared portfolio rules blocked it (position open or daily stop). */
  suppressedByPortfolio?: string;
}

export interface DashboardState {
  generatedAt: number;
  londonTime: string;
  session: Session;
  scanning: boolean;
  lastScanAt: number | null;
  oandaConfigured: boolean;
  telegramConfigured: boolean;
  demoBanner: string | null;
  pairs: PairScan[];
  signals: TradePlan[];
  alerts: AlertRecord[];
  /** Idea 1 (alerts only) forward-test records. */
  idea1?: unknown;
  /** Forward-test log with one row per alert, tagged by method. */
  forwardLog?: unknown;
}
