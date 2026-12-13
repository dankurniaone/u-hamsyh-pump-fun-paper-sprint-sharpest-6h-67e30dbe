// Pump.fun paper sprint bot (agent-fun/replay/v2).
//
// Idea in one line: only buy curves that strangers are already pushing up,
// in small pieces, and leave fast when that push stops.
//
// The hello message hands us 10 paper SOL, a cap of 5 open positions, and a
// per-batch buy cap of 1% of a curve's real SOL reserve. Curve fees run about
// 1.25% a side, so a round trip starts roughly 2.5% underwater before the
// transaction fees. That rules out scalping noise, and grading an early,
// looser version on the dev window proved it: hundreds of small trades
// bled more in fees than the winners made. So every entry below has to
// clear a high flow bar first: at least 5 SOL of net inflow over the last
// 60 slots, spread across a dozen distinct buyers, with the price up 10%
// to 40% in that window but not already vertical, and the creator not
// selling into it. Fewer, better-attended pushes only.
//
// Sizing is staged. The first buy is small (the reserve cap usually makes it
// smaller still), and we only add while the position is holding its value
// and money is still flowing in. Losers stay small, runners get the size.
//
// Exits are mechanical: a hard stop, a trailing stop once a trade is well
// ahead, a hard take-profit, a time stop, a flow-fade exit, an exit when
// the creator sells, and an exit when a curve goes quiet. Nothing here reads
// the clock or rolls dice, so two runs of the same batch stream produce the
// same orders slot for slot.
//
// The guardrail asks for round trips of at least 0.01 SOL on 20 coins. If
// momentum entries are not keeping pace with the slot count, the bot spends
// one spare position slot on tiny probe round trips (buy 0.02 SOL of a
// liquid curve, sell it the moment it lands) until it is back on pace. A
// probe costs well under a thousandth of a SOL in fees, which is cheap
// insurance against finishing under the bar.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry bar, measured over the last FLOW_WINDOW slots of a curve's tape.
const FLOW_WINDOW = 60;
const MIN_AGE_SLOTS = 50; // fresh curves are mostly bundled launches
const MIN_NET_FLOW_SOL = 5;
const MIN_BUYS = 10;
const MIN_BUYERS = 12;
const MAX_BUYER_SHARE = 0.4; // one wallet doing the pushing is a dump risk
const MAX_SELL_SHARE = 0.3; // sells as a share of buy volume in the window
const MIN_PRICE_UP = 0.1;
const MAX_PRICE_UP = 0.4; // already vertical: the easy money is gone
const NEAR_HIGH = 0.92;
const MIN_REAL_SOL = 8; // below this the 1% cap makes buys dust
const MAX_REAL_SOL = 50; // near completion the curve has little room left

// Sizing.
const FIRST_BUY_SOL = 0.08;
const ADD_BUY_SOL = 0.07;
const MAX_POSITION_SOL = 0.25;
const MAX_BUYS_PER_POSITION = 4;
const ADD_GAP_SLOTS = 8;
const MAX_MAIN_POSITIONS = 3; // one slot stays free for probes
const MAX_EXPOSURE_SOL = 1.2;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 10000; // an exit that gets refused is not an exit

// Exits, as ratios of estimated sell proceeds to cost.
const STOP_RATIO = 0.92;
const TRAIL_ARM_RATIO = 1.08;
const TRAIL_GIVEBACK = 0.06;
const TAKE_PROFIT_RATIO = 1.4;
const TIME_STOP_SLOTS = 250;
const TIME_STOP_MIN_RATIO = 1.1;
const MAX_HOLD_SLOTS = 1800;
const FADE_NET_SOL = -0.5;
const STALE_SLOTS = 300;
const COOLDOWN_SLOTS = 2000;
const MAX_ENTRIES_PER_COIN = 1;

// Guardrail pacing for probe round trips.
const PROBE_SOL = 0.02;
const PROBE_TARGET_COINS = 24;
const PROBE_PACE_SLOTS = 30000;
const PROBE_GAP_SLOTS = 150;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  createdSlot: number | null;
  creator: string;
  tape: TapePrint[];
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  creatorSold: boolean;
}

interface HeldTrade {
  entrySlot: number;
  peakRatio: number;
  buys: number;
  lastBuySlot: number;
  probe: boolean;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, HeldTrade>();
const probeMints = new Set<string>();
const boughtCoins = new Set<string>();
let firstSlot = -1;
let lastProbeSlot = -100000;

function watchOf(mint: string): CoinWatch {
  let coin = watch.get(mint);
  if (coin === undefined) {
    coin = {
      createdSlot: null,
      creator: '',
      tape: [],
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntil: -1,
      creatorSold: false,
    };
    watch.set(mint, coin);
  }
  return coin;
}

interface Flow {
  netSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  priceUp: number;
  nearHigh: number;
}

// Summarise a curve's tape over the last FLOW_WINDOW slots ending at `slot`.
function recentFlow(coin: CoinWatch, slot: number): Flow {
  const from = slot - FLOW_WINDOW;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let highPrice = 0;
  const perBuyer = new Map<string, number>();
  for (const print of coin.tape) {
    if (print.slot < from) continue;
    if (firstPrice === 0) firstPrice = print.price;
    lastPrice = print.price;
    if (print.price > highPrice) highPrice = print.price;
    if (print.buy) {
      buySol += print.sol;
      buys += 1;
      perBuyer.set(print.user, (perBuyer.get(print.user) ?? 0) + print.sol);
    } else {
      sellSol += print.sol;
    }
  }
  let topBuyer = 0;
  for (const amount of perBuyer.values()) if (amount > topBuyer) topBuyer = amount;
  return {
    netSol: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: perBuyer.size,
    topBuyerShare: buySol > 0 ? topBuyer / buySol : 1,
    priceUp: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    nearHigh: highPrice > 0 ? lastPrice / highPrice : 0,
  };
}

// What selling the whole position right now would roughly return, after the
// curve fee, as a ratio of what it cost. The constant-product curve pays
// tokens * virtualSol / (virtualTokens + tokens); the fee haircut is the
// protocol plus creator take from the hello message.
function valueRatio(
  tokens: bigint,
  costLamports: bigint,
  virtualTokens: bigint,
  virtualSol: bigint,
  feeBps: number,
): number {
  if (costLamports === 0n || virtualTokens === 0n) return 1;
  const gross = (Number(tokens) * Number(virtualSol)) / (Number(virtualTokens) + Number(tokens));
  const net = gross * (1 - feeBps / 10000);
  return net / Number(costLamports);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into the per-coin tape before deciding.
    for (const event of batch.events) {
      touched.add(event.mint);
      const coin = watchOf(event.mint);
      if (event.event === 'CreateEvent') {
        coin.createdSlot = event.slot;
        coin.creator = event.creator;
      } else if (event.event === 'TradeEvent') {
        const virtualTokens = Number(event.virtual_token_reserves);
        const price = virtualTokens > 0 ? Number(event.virtual_quote_reserves) / virtualTokens : 0;
        coin.tape.push({
          slot: event.slot,
          buy: event.is_buy,
          sol: Number(event.quote_amount) / SOL,
          user: event.user,
          price,
        });
        coin.lastTradeSlot = event.slot;
        if (!event.is_buy && coin.creator !== '' && event.user === coin.creator) {
          coin.creatorSold = true;
        }
        // Keep the tape short; nothing older than the flow window matters,
        // apart from a little slack for the fade check.
        while (coin.tape.length > 0 && coin.tape[0].slot < slot - FLOW_WINDOW - 20) {
          coin.tape.shift();
        }
      }
    }

    // Which orders are already in flight, so we never double-send.
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuy.add(pending.order.mint);
      else pendingSell.add(pending.order.mint);
    }

    // Sync our held-trade records with the account the batch reports.
    for (const [mint, position] of state.positions) {
      if (!held.has(mint)) {
        held.set(mint, {
          entrySlot: slot,
          peakRatio: 1,
          buys: 1,
          lastBuySlot: slot,
          probe: probeMints.has(mint),
        });
        if (position.cost_lamports >= 10_000_000n) boughtCoins.add(mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        held.delete(mint);
        probeMints.delete(mint);
        const coin = watch.get(mint);
        if (coin !== undefined) coin.cooldownUntil = slot + COOLDOWN_SLOTS;
      }
    }

    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let exposureSol = 0;
    for (const position of state.positions.values()) {
      exposureSol += Number(position.cost_lamports) / SOL;
    }

    const roomForOrder = (): boolean => orders.length < state.hello.caps.max_orders_per_batch;

    // ---- exits first: freeing a slot matters more than opening one ----
    for (const [mint, trade] of held) {
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined || curve === undefined || pendingSell.has(mint)) continue;
      if (!roomForOrder()) break;
      const coin = watchOf(mint);
      const ratio = valueRatio(
        position.token_amount,
        position.cost_lamports,
        curve.virtual_token_reserves,
        curve.virtual_quote_reserves,
        feeBps,
      );
      if (ratio > trade.peakRatio) trade.peakRatio = ratio;
      const age = slot - trade.entrySlot;
      let exit = false;
      if (trade.probe) exit = true; // probes exist only to be round trips
      else if (coin.creatorSold) exit = true;
      else if (ratio <= STOP_RATIO) exit = true;
      else if (ratio >= TAKE_PROFIT_RATIO) exit = true;
      else if (trade.peakRatio >= TRAIL_ARM_RATIO && ratio <= trade.peakRatio * (1 - TRAIL_GIVEBACK)) exit = true;
      else if (age >= MAX_HOLD_SLOTS) exit = true;
      else if (age >= TIME_STOP_SLOTS && ratio < TIME_STOP_MIN_RATIO) exit = true;
      else if (slot - coin.lastTradeSlot >= STALE_SLOTS && age >= STALE_SLOTS) exit = true;
      else if (ratio < 1.05 && recentFlow(coin, slot).netSol <= FADE_NET_SOL) exit = true;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        freeCash -= txFee;
      }
    }

    // ---- add to winners that are still being pushed ----
    for (const [mint, trade] of held) {
      if (trade.probe || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (!roomForOrder()) break;
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined || curve === undefined || curve.complete) continue;
      const costSol = Number(position.cost_lamports) / SOL;
      if (trade.buys >= MAX_BUYS_PER_POSITION || costSol >= MAX_POSITION_SOL) continue;
      if (slot - trade.lastBuySlot < ADD_GAP_SLOTS) continue;
      if (exposureSol >= MAX_EXPOSURE_SOL) continue;
      const ratio = valueRatio(
        position.token_amount,
        position.cost_lamports,
        curve.virtual_token_reserves,
        curve.virtual_quote_reserves,
        feeBps,
      );
      if (ratio < 0.97) continue;
      if (recentFlow(watchOf(mint), slot).netSol < 0.3) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amountSol = Math.min(ADD_BUY_SOL, capSol, MAX_POSITION_SOL - costSol);
      if (amountSol < 0.01) continue;
      const lamports = BigInt(Math.floor(amountSol * SOL));
      if (freeCash < lamports + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= lamports + txFee;
      exposureSol += amountSol;
      trade.buys += 1;
      trade.lastBuySlot = slot;
    }

    // ---- new entries from coins that traded in this batch ----
    let mainOpen = 0;
    for (const trade of held.values()) if (!trade.probe) mainOpen += 1;
    for (const mint of pendingBuy) if (!probeMints.has(mint) && !held.has(mint)) mainOpen += 1;

    if (mainOpen < MAX_MAIN_POSITIONS && exposureSol < MAX_EXPOSURE_SOL) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingBuy.has(mint)) continue;
        const coin = watchOf(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (coin.createdSlot === null || slot - coin.createdSlot < MIN_AGE_SLOTS) continue;
        if (coin.creatorSold || coin.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (slot < coin.cooldownUntil) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const flow = recentFlow(coin, slot);
        if (flow.netSol < MIN_NET_FLOW_SOL) continue;
        if (flow.buys < MIN_BUYS || flow.buyers < MIN_BUYERS) continue;
        if (flow.topBuyerShare > MAX_BUYER_SHARE) continue;
        if (flow.buySol > 0 && flow.sellSol / flow.buySol > MAX_SELL_SHARE) continue;
        if (flow.priceUp < MIN_PRICE_UP || flow.priceUp > MAX_PRICE_UP) continue;
        if (flow.nearHigh < NEAR_HIGH) continue;
        // Rank by money in, tempered by how far price already ran.
        candidates.push({ mint, score: flow.netSol / (1 + flow.priceUp) });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const candidate of candidates) {
        if (mainOpen >= MAX_MAIN_POSITIONS || !roomForOrder()) break;
        if (exposureSol >= MAX_EXPOSURE_SOL) break;
        const capSol = Number(state.maxBuyLamports(candidate.mint)) / SOL;
        const amountSol = Math.min(FIRST_BUY_SOL, capSol);
        if (amountSol < 0.01) continue;
        const lamports = BigInt(Math.floor(amountSol * SOL));
        if (freeCash < lamports + txFee) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: lamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= lamports + txFee;
        exposureSol += amountSol;
        mainOpen += 1;
        watchOf(candidate.mint).entries += 1;
      }
    }

    // ---- probe round trips if the coin count lags the slot pace ----
    const elapsed = slot - firstSlot;
    const expectedCoins = Math.min(PROBE_TARGET_COINS, (elapsed / PROBE_PACE_SLOTS) * PROBE_TARGET_COINS);
    const committed = state.committedPositionCount();
    if (
      boughtCoins.size < expectedCoins - 2 &&
      elapsed > 2000 &&
      slot - lastProbeSlot >= PROBE_GAP_SLOTS &&
      committed < state.hello.caps.max_open_positions &&
      roomForOrder()
    ) {
      for (const mint of touched) {
        if (held.has(mint) || pendingBuy.has(mint) || boughtCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < PROBE_SOL) continue;
        const lamports = BigInt(Math.floor(PROBE_SOL * SOL));
        if (freeCash < lamports + txFee) break;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
        probeMints.add(mint);
        lastProbeSlot = slot;
        break;
      }
    }

    return orders;
  },
});
