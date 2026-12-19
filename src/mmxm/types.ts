export const PAIRS = ["EUR/USD", "GBP/USD", "XAU/USD", "BTC/USD"] as const;
export type Pair = (typeof PAIRS)[number];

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
  level: number;
  kind: "high" | "low";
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
  rrOk: boolean;
  rejectedReason: string | null;
  triggerTime: number;
  notes: string[];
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
  timeframes: Record<Timeframe, TimeframeState>;
  updatedAt: number;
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
}
