//+------------------------------------------------------------------+
//|                                   MMXM_Dashboard_Markup.mq5      |
//|                     MMXM Buy/Sell Desk - live chart markup (v1)  |
//+------------------------------------------------------------------+
//|  100% READ-ONLY VISUAL MARKUP EXPERT ADVISOR - NO TRADING.       |
//|                                                                  |
//|  - Places no orders, modifies no positions, never touches your   |
//|    account or funds. It only DRAWS chart objects (prefix MMXM_). |
//|  - It is an Expert Advisor (not an indicator) for one reason:    |
//|    MQL5 indicators cannot call WebRequest(); EAs and scripts can.|
//|  - It needs NO trading permission. The only setting required is: |
//|      Tools -> Options -> Expert Advisors ->                      |
//|      [x] Allow WebRequest for listed URL                         |
//|      add:  https://mmxm-alert-dashboard.onrender.com             |
//|  - Removing the EA deletes every MMXM_ object it drew.           |
//|                                                                  |
//|  Every PollSeconds it GETs                                       |
//|    <DashboardUrl>/api/mt5/markup?format=mt5&symbol=<chart symbol>|
//|  and draws, for the live alert (or the current setup / HTF       |
//|  context when no alert is active):                               |
//|    - entry FVG + CISD series shaded boxes                        |
//|    - Protected SL, Entry zone, current-leg 50% EQ, TP1, TP2,     |
//|      swept level and CISD level lines (right-aligned labels)     |
//|    - numbered trigger markers (sweep, SMT, CISD, displacement,   |
//|      iFVG, 50% EQ pullback, alert candle, entry/TP/SL events)    |
//|    - a compact HUD with 1H bias/DOL, setup, status and SMT       |
//|  Best on M1 or M5 charts. Prices come from the dashboard feed    |
//|  (OANDA / Kraken), so levels can differ slightly from your       |
//|  broker's quotes (a few points on FX, more on BTC).              |
//+------------------------------------------------------------------+
#property copyright   "Shaun Smith - MMXM Buy/Sell Desk"
#property link        "https://mmxm-alert-dashboard.onrender.com"
#property version     "1.00"
#property strict
#property description "MMXM Dashboard Live Visual Markup (Read-Only - No Trading)"

//--- inputs
input string DashboardUrl              = "https://mmxm-alert-dashboard.onrender.com"; // Dashboard base URL
input int    PollSeconds               = 10;     // Seconds between refreshes
input string PairOverride              = "";     // Blank = auto from chart symbol; or EUR/USD, GBP/USD, XAU/USD, BTC/USD
input int    BrokerOffsetOverrideHours = 99;     // 99 = auto-detect broker server time vs UTC; else fixed hours
input bool   ShowHudPanel              = true;   // Corner info panel
input bool   HudOnRight                = false;  // true = top-right, false = top-left
input bool   ShowZones                 = true;   // Shaded FVG / CISD boxes
input bool   ShowLevels                = true;   // SL / Entry / EQ / TP lines
input bool   ShowMarkers               = true;   // Numbered trigger markers
input bool   ForceChartShift           = true;   // Keep a right margin so labels are readable
input color  ColBuyZone                = C'24,86,60';   // BUY entry FVG fill
input color  ColSellZone               = C'104,40,64';  // SELL entry FVG fill
input color  ColCisdZone               = C'102,74,20';  // CISD series fill

//--- constants
#define PFX "MMXM_"

//--- parsed payload
struct MmxmZone
  {
   string kind;
   string label;
   long   t1;
   long   t2;
   double low;
   double high;
  };

struct MmxmMarker
  {
   int    num;
   string role;
   string label;
   long   time;
   double price;
   string pos;
   string detail;
  };

struct MmxmData
  {
   string pair, source, session, londonTime, h1Bias, h1Zone, feed, alertId, note;
   bool   marketOpen;
   double h1Dol, h1Eq, h1EqLow, h1EqHigh, price;
   long   updatedAt;
   bool   hasSetup;
   string id, dir, grade, cisdMode, tradeStatus, tradeStatusLabel, smt;
   double rr;
   double entryLow, entryHigh, sl, tp1, tp2, legEq, legLow, legHigh, swept, cisdLevel;
   MmxmZone   zones[];
   MmxmMarker markers[];
  };

MmxmData g_d;
long     g_offset      = 0;      // broker server time minus UTC, seconds
string   g_lastPayload = "";
datetime g_lastBar     = 0;
datetime g_lastSync    = 0;
int      g_err         = 0;      // 0 ok, 4060 = URL not allowed, other = WebRequest error, -http = HTTP error
string   g_errText     = "";

//+------------------------------------------------------------------+
//| helpers                                                          |
//+------------------------------------------------------------------+
string Fld(const string &f[], const int k, const int i)
  {
   if(i >= k)
      return "";
   return f[i];
  }

double Dbl(const string s)
  {
   if(StringLen(s) == 0)
      return 0.0;
   return StringToDouble(s);
  }

long Lng(const string s)
  {
   if(StringLen(s) == 0)
      return 0;
   return StringToInteger(s);
  }

string UrlEncode(const string s)
  {
   string out = "";
   uchar  b[];
   int    n = StringToCharArray(s, b, 0, WHOLE_ARRAY, CP_UTF8) - 1;
   for(int i = 0; i < n; i++)
     {
      uchar c = b[i];
      bool safe = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '-' || c == '_' || c == '.';
      if(safe)
         out += CharToString(c);
      else
         out += StringFormat("%%%02X", c);
     }
   return out;
  }

datetime ToServer(const long utc)
  {
   return (datetime)(utc + g_offset);
  }

void UpdateOffset()
  {
   if(BrokerOffsetOverrideHours != 99)
     {
      g_offset = (long)BrokerOffsetOverrideHours * 3600;
      return;
     }
   // TimeTradeServer() keeps running on weekends (TimeCurrent() freezes at the last quote).
   double raw = (double)(TimeTradeServer() - TimeGMT());
   g_offset = (long)(MathRound(raw / 900.0) * 900.0);
  }

bool IsTerminalStatus(const string st)
  {
   return(st == "sl_hit" || st == "tp1_hit" || st == "tp2_hit" || st == "invalidated");
  }

color RoleColor(const string role)
  {
   if(role == "sweep")         return C'255,176,0';
   if(role == "smt")           return C'0,220,255';
   if(role == "cisd")          return clrDodgerBlue;
   if(role == "displacement")  return C'160,110,255';
   if(role == "fvg_inversion") return C'205,160,255';
   if(role == "eq")            return C'255,60,255';
   if(role == "alert")         return clrWhite;
   if(role == "outcome_win")   return C'60,220,110';
   if(role == "outcome_loss")  return C'255,80,80';
   if(role == "outcome_entry") return C'120,200,255';
   return clrSilver;
  }

string RoleShort(const string role, const string label)
  {
   if(role == "sweep")         return "Sweep";
   if(role == "smt")           return "SMT";
   if(role == "cisd")          return "CISD";
   if(role == "displacement")  return "FVG disp";
   if(role == "fvg_inversion") return "iFVG";
   if(role == "eq")            return "50% EQ";
   if(role == "alert")         return "ALERT";
   return label;
  }

//+------------------------------------------------------------------+
//| object helpers                                                   |
//+------------------------------------------------------------------+
void Prep(const string nm)
  {
   ObjectSetInteger(0, nm, OBJPROP_SELECTABLE, false);
   ObjectSetInteger(0, nm, OBJPROP_SELECTED, false);
  }

void DrawRect(const string nm, const datetime t1, const datetime t2, const double hi, const double lo,
              const color clr, const string tip)
  {
   if(ObjectFind(0, nm) < 0)
      if(!ObjectCreate(0, nm, OBJ_RECTANGLE, 0, t1, hi, t2, lo))
         return;
   ObjectSetInteger(0, nm, OBJPROP_COLOR, clr);
   ObjectSetInteger(0, nm, OBJPROP_FILL, true);
   ObjectSetInteger(0, nm, OBJPROP_BACK, true);
   ObjectSetString(0, nm, OBJPROP_TOOLTIP, tip);
   Prep(nm);
  }

void DrawText(const string nm, const datetime t, const double price, const string txt, const color clr,
              const ENUM_ANCHOR_POINT anchor, const int size)
  {
   if(ObjectFind(0, nm) < 0)
      if(!ObjectCreate(0, nm, OBJ_TEXT, 0, t, price))
         return;
   ObjectSetString(0, nm, OBJPROP_TEXT, txt);
   ObjectSetString(0, nm, OBJPROP_FONT, "Arial");
   ObjectSetInteger(0, nm, OBJPROP_FONTSIZE, size);
   ObjectSetInteger(0, nm, OBJPROP_COLOR, clr);
   ObjectSetInteger(0, nm, OBJPROP_ANCHOR, anchor);
   Prep(nm);
  }

// Horizontal price line (trend line with a right ray) plus a label just right of the latest bar.
void DrawLevel(const string key, const string txt, const double price, const color clr,
               const ENUM_LINE_STYLE style, const datetime t0, const datetime tLabel)
  {
   if(price <= 0.0)
      return;
   string nm = PFX + "L_" + key;
   datetime t1 = t0 + (datetime)(PeriodSeconds() * 10);
   if(ObjectFind(0, nm) < 0)
      if(!ObjectCreate(0, nm, OBJ_TREND, 0, t0, price, t1, price))
         return;
   ObjectSetInteger(0, nm, OBJPROP_COLOR, clr);
   ObjectSetInteger(0, nm, OBJPROP_STYLE, style);
   ObjectSetInteger(0, nm, OBJPROP_WIDTH, 1);
   ObjectSetInteger(0, nm, OBJPROP_RAY_RIGHT, true);
   ObjectSetInteger(0, nm, OBJPROP_BACK, false);
   ObjectSetString(0, nm, OBJPROP_TOOLTIP, txt + " " + DoubleToString(price, _Digits));
   Prep(nm);
   DrawText(PFX + "LT_" + key, tLabel, price, txt + "  " + DoubleToString(price, _Digits), clr, ANCHOR_LEFT_LOWER, 8);
  }

void DrawMarker(const MmxmMarker &m)
  {
   color clr = RoleColor(m.role);
   datetime t = ToServer(m.time);
   bool below = (m.pos == "below");
   string id = PFX + "M" + IntegerToString(m.num);
   string nm = id + "_A";
   if(ObjectFind(0, nm) < 0)
      if(!ObjectCreate(0, nm, OBJ_ARROW, 0, t, m.price))
         return;
   ObjectSetInteger(0, nm, OBJPROP_ARROWCODE, below ? 233 : 234);   // up arrow under the candle / down arrow above it
   ObjectSetInteger(0, nm, OBJPROP_ANCHOR, below ? ANCHOR_TOP : ANCHOR_BOTTOM);
   ObjectSetInteger(0, nm, OBJPROP_COLOR, clr);
   ObjectSetInteger(0, nm, OBJPROP_WIDTH, 2);
   ObjectSetString(0, nm, OBJPROP_TOOLTIP, IntegerToString(m.num) + ". " + m.label + " - " + m.detail);
   Prep(nm);

   double hi = ChartGetDouble(0, CHART_PRICE_MAX);
   double lo = ChartGetDouble(0, CHART_PRICE_MIN);
   double pad = (hi > lo) ? (hi - lo) * 0.035 : 0.0;
   double py = below ? m.price - pad : m.price + pad;
   DrawText(id + "_T", t, py, IntegerToString(m.num) + " " + RoleShort(m.role, m.label), clr,
            below ? ANCHOR_UPPER : ANCHOR_LOWER, 9);
   ObjectSetString(0, id + "_T", OBJPROP_TOOLTIP, m.detail);
  }

//+------------------------------------------------------------------+
//| HUD                                                              |
//+------------------------------------------------------------------+
void HudLine(const int idx, const string txt, const color clr)
  {
   string nm = PFX + "HUD_" + IntegerToString(idx);
   if(ObjectFind(0, nm) < 0)
      if(!ObjectCreate(0, nm, OBJ_LABEL, 0, 0, 0))
         return;
   ENUM_BASE_CORNER corner = HudOnRight ? CORNER_RIGHT_UPPER : CORNER_LEFT_UPPER;
   ENUM_ANCHOR_POINT anc   = HudOnRight ? ANCHOR_RIGHT_UPPER : ANCHOR_LEFT_UPPER;
   ObjectSetInteger(0, nm, OBJPROP_CORNER, corner);
   ObjectSetInteger(0, nm, OBJPROP_ANCHOR, anc);
   ObjectSetInteger(0, nm, OBJPROP_XDISTANCE, 14);
   ObjectSetInteger(0, nm, OBJPROP_YDISTANCE, 14 + idx * 16);
   ObjectSetString(0, nm, OBJPROP_TEXT, txt);
   ObjectSetString(0, nm, OBJPROP_FONT, "Consolas");
   ObjectSetInteger(0, nm, OBJPROP_FONTSIZE, 9);
   ObjectSetInteger(0, nm, OBJPROP_COLOR, clr);
   Prep(nm);
  }

void DrawHud()
  {
   if(!ShowHudPanel)
      return;
   string lines[];
   color  cols[];
   int    n = 0;
   ArrayResize(lines, 10);
   ArrayResize(cols, 10);

   string title = "MMXM LIVE MARKUP | " + (StringLen(g_d.pair) > 0 ? g_d.pair : _Symbol);
   lines[n] = title; cols[n] = clrWhite; n++;

   if(g_err == 4060)
     {
      lines[n] = "Add " + DashboardUrl; cols[n] = C'255,176,0'; n++;
      lines[n] = "in Tools -> Options -> Expert Advisors -> Allow WebRequest"; cols[n] = C'255,176,0'; n++;
     }
   else if(g_err != 0 && StringLen(g_d.pair) == 0)
     {
      lines[n] = g_errText; cols[n] = C'255,120,120'; n++;
     }
   else
     {
      string stale = (g_err != 0) ? "  [sync failed - showing last data]" : "";
      lines[n] = "Session: " + g_d.session + " | " + g_d.londonTime + " London" + stale; cols[n] = clrSilver; n++;
      string bias = g_d.h1Bias;
      StringToUpper(bias);
      string dol = (g_d.h1Dol > 0.0) ? DoubleToString(g_d.h1Dol, _Digits) : "-";
      lines[n] = "1H Bias: " + bias + " | DOL " + dol; cols[n] = clrSilver; n++;
      if(g_d.hasSetup)
        {
         string d = g_d.dir;
         StringToUpper(d);
         string mode = (g_d.cisdMode == "early_smt") ? "Early SMT CISD" : (g_d.cisdMode == "structural") ? "Structural CISD" : "Standard CISD";
         string tag = (g_d.source == "alert") ? "" : (g_d.source == "setup") ? " [LIVE SETUP]" : " [WATCHING]";
         lines[n] = d + " " + g_d.grade + " | RR 1:" + DoubleToString(g_d.rr, 2) + " | " + mode + tag;
         cols[n] = (g_d.dir == "buy") ? C'90,230,150' : C'255,130,150';
         n++;
         lines[n] = "Status: " + g_d.tradeStatusLabel; cols[n] = clrWhite; n++;
         lines[n] = "SMT: " + g_d.smt; cols[n] = C'0,220,255'; n++;
        }
      else
        {
         lines[n] = (g_d.source == "demo") ? "Markup paused - dashboard on demo data" : "No active setup - HTF context only";
         cols[n] = C'255,176,0'; n++;
        }
      if(StringLen(g_d.note) > 0)
        {
         lines[n] = StringSubstr(g_d.note, 0, 70); cols[n] = clrGray; n++;
        }
      lines[n] = "Synced " + TimeToString(g_lastSync, TIME_SECONDS) + " local"; cols[n] = clrGray; n++;
     }

   string bg = PFX + "HUD_BG";
   if(ObjectFind(0, bg) < 0)
      ObjectCreate(0, bg, OBJ_RECTANGLE_LABEL, 0, 0, 0);
   ObjectSetInteger(0, bg, OBJPROP_CORNER, HudOnRight ? CORNER_RIGHT_UPPER : CORNER_LEFT_UPPER);
   ObjectSetInteger(0, bg, OBJPROP_XDISTANCE, 8);
   ObjectSetInteger(0, bg, OBJPROP_YDISTANCE, 8);
   ObjectSetInteger(0, bg, OBJPROP_XSIZE, 400);
   ObjectSetInteger(0, bg, OBJPROP_YSIZE, 16 * n + 12);
   ObjectSetInteger(0, bg, OBJPROP_BGCOLOR, C'16,20,28');
   ObjectSetInteger(0, bg, OBJPROP_BORDER_TYPE, BORDER_FLAT);
   ObjectSetInteger(0, bg, OBJPROP_COLOR, C'60,70,90');
   Prep(bg);

   for(int i = 0; i < n; i++)
      HudLine(i, lines[i], cols[i]);
   for(int j = n; j < 10; j++)
      ObjectDelete(0, PFX + "HUD_" + IntegerToString(j));
  }

//+------------------------------------------------------------------+
//| clear / draw                                                     |
//+------------------------------------------------------------------+
void ClearAll(const bool keepHud)
  {
   for(int i = ObjectsTotal(0, 0, -1) - 1; i >= 0; i--)
     {
      string nm = ObjectName(0, i, 0, -1);
      if(StringFind(nm, PFX) != 0)
         continue;
      if(keepHud && StringFind(nm, PFX + "HUD_") == 0)
         continue;
      ObjectDelete(0, nm);
     }
  }

void DrawAll()
  {
   ClearAll(true);
   datetime bar0   = iTime(_Symbol, _Period, 0);
   datetime tLabel = bar0 + (datetime)(PeriodSeconds() * 2);

   if(g_d.hasSetup)
     {
      bool buy = (g_d.dir == "buy");
      bool open = !IsTerminalStatus(g_d.tradeStatus);

      // earliest time involved -> where the horizontal lines start
      datetime t0 = bar0 - (datetime)(PeriodSeconds() * 60);
      int nz = ArraySize(g_d.zones);
      int nm = ArraySize(g_d.markers);
      for(int i = 0; i < nz; i++)
         if(ToServer(g_d.zones[i].t1) < t0 && ToServer(g_d.zones[i].t1) > 0)
            t0 = ToServer(g_d.zones[i].t1);
      for(int i = 0; i < nm; i++)
         if(ToServer(g_d.markers[i].time) < t0 && ToServer(g_d.markers[i].time) > 0)
            t0 = ToServer(g_d.markers[i].time);

      if(ShowZones)
        {
         for(int i = 0; i < nz; i++)
           {
            datetime a = ToServer(g_d.zones[i].t1);
            datetime b = ToServer(g_d.zones[i].t2);
            color c;
            if(g_d.zones[i].kind == "entry_fvg")
              {
               c = buy ? ColBuyZone : ColSellZone;
               if(open)
                  b = bar0 + (datetime)(PeriodSeconds() * 3);   // keep the entry box running until price taps it
              }
            else
               c = ColCisdZone;
            if(b <= a)
               b = a + (datetime)(PeriodSeconds() * 2);
            string zn = PFX + "Z" + IntegerToString(i);
            DrawRect(zn, a, b, g_d.zones[i].high, g_d.zones[i].low, c, g_d.zones[i].label);
            DrawText(zn + "_T", a, g_d.zones[i].high, g_d.zones[i].label, c == ColCisdZone ? C'230,170,60' : (buy ? C'110,230,170' : C'255,150,180'),
                     ANCHOR_LEFT_LOWER, 8);
           }
        }

      if(ShowLevels)
        {
         DrawLevel("SL",    "Protected SL",   g_d.sl,        clrTomato,        STYLE_DASH, t0, tLabel);
         DrawLevel("EH",    "Entry zone hi",  g_d.entryHigh, C'130,200,160',   STYLE_DASH, t0, tLabel);
         DrawLevel("EL",    "Entry zone lo",  g_d.entryLow,  C'130,200,160',   STYLE_DASH, t0, tLabel);
         DrawLevel("EQ",    "50% EQ",         g_d.legEq,     C'255,60,255',    STYLE_DASH, t0, tLabel);
         DrawLevel("TP1",   "TP1 Partial",    g_d.tp1,       C'0,190,180',     STYLE_DASH, t0, tLabel);
         DrawLevel("TP2",   "TP2 DOL Runner", g_d.tp2,       clrGold,          STYLE_DASH, t0, tLabel);
         DrawLevel("SWEPT", "Swept level",    g_d.swept,     clrDarkGray,      STYLE_DOT,  t0, tLabel);
         DrawLevel("CISD",  "CISD level",     g_d.cisdLevel, clrDarkGray,      STYLE_DOT,  t0, tLabel);
        }

      if(ShowMarkers)
         for(int i = 0; i < nm; i++)
            DrawMarker(g_d.markers[i]);
     }
   else if(ShowLevels && g_d.h1EqHigh > 0.0 && g_d.h1EqLow > 0.0)
     {
      // No setup: show the 1H dealing range and its 50% EQ as context.
      datetime t0 = bar0 - (datetime)(PeriodSeconds() * 120);
      DrawLevel("H1H",  "1H range high", g_d.h1EqHigh, clrDimGray,    STYLE_DOT,  t0, tLabel);
      DrawLevel("H1L",  "1H range low",  g_d.h1EqLow,  clrDimGray,    STYLE_DOT,  t0, tLabel);
      DrawLevel("H1EQ", "1H 50% EQ",     g_d.h1Eq,     C'255,60,255', STYLE_DASH, t0, tLabel);
     }
   DrawHud();
   ChartRedraw(0);
  }

//+------------------------------------------------------------------+
//| payload parsing                                                  |
//+------------------------------------------------------------------+
void ResetData()
  {
   g_d.pair = ""; g_d.source = ""; g_d.session = ""; g_d.londonTime = ""; g_d.h1Bias = ""; g_d.h1Zone = "";
   g_d.feed = ""; g_d.alertId = ""; g_d.note = "";
   g_d.marketOpen = false; g_d.h1Dol = 0; g_d.h1Eq = 0; g_d.h1EqLow = 0; g_d.h1EqHigh = 0; g_d.price = 0; g_d.updatedAt = 0;
   g_d.hasSetup = false;
   g_d.id = ""; g_d.dir = ""; g_d.grade = ""; g_d.cisdMode = ""; g_d.tradeStatus = ""; g_d.tradeStatusLabel = ""; g_d.smt = "";
   g_d.rr = 0; g_d.entryLow = 0; g_d.entryHigh = 0; g_d.sl = 0; g_d.tp1 = 0; g_d.tp2 = 0;
   g_d.legEq = 0; g_d.legLow = 0; g_d.legHigh = 0; g_d.swept = 0; g_d.cisdLevel = 0;
   ArrayResize(g_d.zones, 0);
   ArrayResize(g_d.markers, 0);
  }

bool ParsePayload(const string body)
  {
   string lines[];
   int nl = StringSplit(body, '\n', lines);
   if(nl <= 0)
      return false;
   ResetData();
   bool gotMeta = false;
   for(int i = 0; i < nl; i++)
     {
      string line = lines[i];
      StringTrimLeft(line);
      StringTrimRight(line);
      if(StringLen(line) == 0)
         continue;
      string f[];
      int k = StringSplit(line, '|', f);
      if(k < 1)
         continue;
      string tag = f[0];
      if(tag == "META")
        {
         g_d.pair       = Fld(f, k, 1);
         g_d.source     = Fld(f, k, 2);
         g_d.marketOpen = (Fld(f, k, 3) == "1");
         g_d.session    = Fld(f, k, 4);
         g_d.londonTime = Fld(f, k, 5);
         g_d.h1Bias     = Fld(f, k, 6);
         g_d.h1Dol      = Dbl(Fld(f, k, 7));
         g_d.h1Eq       = Dbl(Fld(f, k, 8));
         g_d.updatedAt  = Lng(Fld(f, k, 9));
         g_d.h1EqLow    = Dbl(Fld(f, k, 10));
         g_d.h1EqHigh   = Dbl(Fld(f, k, 11));
         g_d.h1Zone     = Fld(f, k, 12);
         g_d.price      = Dbl(Fld(f, k, 13));
         g_d.feed       = Fld(f, k, 14);
         g_d.alertId    = Fld(f, k, 15);
         gotMeta = true;
        }
      else if(tag == "SETUP")
        {
         g_d.hasSetup         = true;
         g_d.id               = Fld(f, k, 1);
         g_d.dir              = Fld(f, k, 2);
         g_d.grade            = Fld(f, k, 3);
         g_d.cisdMode         = Fld(f, k, 4);
         g_d.rr               = Dbl(Fld(f, k, 5));
         g_d.tradeStatus      = Fld(f, k, 7);
         g_d.tradeStatusLabel = Fld(f, k, 8);
         g_d.entryLow         = Dbl(Fld(f, k, 9));
         g_d.entryHigh        = Dbl(Fld(f, k, 10));
         g_d.sl               = Dbl(Fld(f, k, 11));
         g_d.tp1              = Dbl(Fld(f, k, 12));
         g_d.tp2              = Dbl(Fld(f, k, 13));
         g_d.legEq            = Dbl(Fld(f, k, 14));
         g_d.legLow           = Dbl(Fld(f, k, 15));
         g_d.legHigh          = Dbl(Fld(f, k, 16));
         g_d.swept            = Dbl(Fld(f, k, 17));
         g_d.cisdLevel        = Dbl(Fld(f, k, 18));
         g_d.smt              = Fld(f, k, 19);
        }
      else if(tag == "ZONE")
        {
         int z = ArraySize(g_d.zones);
         ArrayResize(g_d.zones, z + 1);
         g_d.zones[z].kind  = Fld(f, k, 1);
         g_d.zones[z].label = Fld(f, k, 2);
         g_d.zones[z].t1    = Lng(Fld(f, k, 3));
         g_d.zones[z].t2    = Lng(Fld(f, k, 4));
         g_d.zones[z].low   = Dbl(Fld(f, k, 5));
         g_d.zones[z].high  = Dbl(Fld(f, k, 6));
        }
      else if(tag == "MARKER")
        {
         int m = ArraySize(g_d.markers);
         ArrayResize(g_d.markers, m + 1);
         g_d.markers[m].num    = (int)Lng(Fld(f, k, 1));
         g_d.markers[m].role   = Fld(f, k, 2);
         g_d.markers[m].label  = Fld(f, k, 3);
         g_d.markers[m].time   = Lng(Fld(f, k, 4));
         g_d.markers[m].price  = Dbl(Fld(f, k, 5));
         g_d.markers[m].pos    = Fld(f, k, 6);
         g_d.markers[m].detail = Fld(f, k, 7);
        }
      else if(tag == "NOTE")
        {
         if(StringLen(g_d.note) == 0)
            g_d.note = Fld(f, k, 1);
        }
      else if(tag == "ERR")
        {
         g_errText = Fld(f, k, 1);
         return false;
        }
     }
   return gotMeta;
  }

//+------------------------------------------------------------------+
//| polling                                                          |
//+------------------------------------------------------------------+
void Poll()
  {
   UpdateOffset();
   string url = DashboardUrl;
   while(StringLen(url) > 0 && StringSubstr(url, StringLen(url) - 1, 1) == "/")
      url = StringSubstr(url, 0, StringLen(url) - 1);
   url += "/api/mt5/markup?format=mt5&";
   if(StringLen(PairOverride) > 0)
      url += "pair=" + UrlEncode(PairOverride);
   else
      url += "symbol=" + UrlEncode(_Symbol);

   char   post[];
   char   res[];
   string rh = "";
   ArrayResize(post, 0);
   ResetLastError();
   int code = WebRequest("GET", url, "Accept: text/plain\r\n", 8000, post, res, rh);
   if(code == -1)
     {
      int e = GetLastError();
      g_err = (e == 0) ? -1 : e;
      g_errText = (e == 4060) ? "WebRequest URL not allowed" : "WebRequest failed, error " + IntegerToString(e);
      if(e == 4060)
        {
         ResetData();
         ClearAll(true);
        }
      DrawHud();
      ChartRedraw(0);
      return;
     }
   string body = CharArrayToString(res, 0, WHOLE_ARRAY, CP_UTF8);
   if(code != 200)
     {
      g_err = -code;
      g_errText = "Server HTTP " + IntegerToString(code);
      string lines2[];
      if(StringSplit(body, '\n', lines2) > 0 && StringFind(lines2[0], "ERR|") == 0)
         g_errText = StringSubstr(lines2[0], 4);
      DrawHud();
      ChartRedraw(0);
      return;
     }
   if(body == g_lastPayload && iTime(_Symbol, _Period, 0) == g_lastBar && g_err == 0)
     {
      g_lastSync = TimeLocal();
      DrawHud();
      return;
     }
   if(!ParsePayload(body))
     {
      g_err = -2;
      g_errText = "Unreadable server reply";
      DrawHud();
      ChartRedraw(0);
      return;
     }
   g_err = 0;
   g_errText = "";
   g_lastPayload = body;
   g_lastBar = iTime(_Symbol, _Period, 0);
   g_lastSync = TimeLocal();
   DrawAll();
  }

//+------------------------------------------------------------------+
//| events                                                           |
//+------------------------------------------------------------------+
int OnInit()
  {
   ResetData();
   if(ForceChartShift)
      ChartSetInteger(0, CHART_SHIFT, true);
   int secs = (PollSeconds < 3) ? 3 : PollSeconds;
   EventSetTimer(secs);
   DrawHud();
   Poll();
   return(INIT_SUCCEEDED);
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   ClearAll(false);
   ChartRedraw(0);
  }

void OnTimer()
  {
   Poll();
  }

void OnTick()
  {
   // Nothing to do: all refreshes are driven by the timer (works on weekends / no ticks too).
  }
//+------------------------------------------------------------------+
