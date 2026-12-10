import { createClient } from "npm:@supabase/supabase-js@2";

const projectUrl = Deno.env.get("SUPABASE_URL")!;
const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const serviceKey = secretKeys["john_worker"];
const admin = serviceKey ? createClient(projectUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false }
}) : null;

const INTERVALS = new Set(["1m","3m","5m","15m","30m","1h","2h","4h","6h","8h","12h","1d","3d","1w","1M"]);
const SYMBOL = /^[A-Z0-9]{5,20}$/;

const TIMEFRAME_PARENT = {
  "1m":"5m","3m":"15m","5m":"15m","15m":"1h","30m":"2h",
  "1h":"4h","2h":"6h","4h":"12h","6h":"1d","8h":"1d",
  "12h":"3d","1d":"1w","3d":"1w","1w":"1M","1M":null
};
const TF_MS = {
  "1m":60000,"3m":180000,"5m":300000,"15m":900000,"30m":1800000,
  "1h":3600000,"2h":7200000,"4h":14400000,"6h":21600000,"8h":28800000,
  "12h":43200000,"1d":86400000,"3d":259200000,"1w":604800000,"1M":2592000000
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const candleFromBinance = k => ({
  source:"binance_closed_ohlcv",
  openTime:new Date(Number(k[0])).toISOString(),
  closeTime:new Date(Number(k[6])).toISOString(),
  open:Number(k[1]), high:Number(k[2]), low:Number(k[3]), close:Number(k[4]),
  baseVolume:Number(k[5]), quoteVolume:Number(k[7]), trades:Number(k[8]),
  takerBuyBase:Number(k[9]), takerBuyQuote:Number(k[10])
});
function candleDirection(candles) {
  if (!candles || candles.length < 12) return 0;
  const recent=candles.slice(-12), net=recent.at(-1).close-recent[0].open;
  return Math.abs(net)<1e-12 ? 0 : net>0 ? 1 : -1;
}
function directionalNotional(c, direction) {
  const quote=Math.max(0,Number(c.quoteVolume)||0);
  const buy=clamp(Number(c.takerBuyQuote)||0,0,quote);
  return direction===1 ? buy : Math.max(0,quote-buy);
}
function capacityAwareDestination(candles,direction,capacity,zone=null) {
  const usable=(candles||[]).filter(c=>Number(c.high)>0&&Number(c.low)>0&&Number(c.close)>0);
  if(usable.length<14||!(Number(capacity)>0)||![1,-1].includes(Number(direction)))return null;
  const recent=usable.slice(-40);
  const ranges=recent.slice(1).map((c,i)=>{
    const p=recent[i];
    return Math.max(Number(c.high)-Number(c.low),Math.abs(Number(c.high)-Number(p.close)),Math.abs(Number(c.low)-Number(p.close)));
  }).filter(x=>x>0).sort((a,b)=>a-b);
  if(!ranges.length)return null;
  const atr=ranges[Math.floor(ranges.length*.5)];
  const perCandle=recent.map(c=>directionalNotional(c,direction)).filter(x=>x>0).sort((a,b)=>a-b);
  if(!perCandle.length)return null;
  const medianFlow=perCandle[Math.floor(perCandle.length*.5)];
  const equivalentBars=clamp(Number(capacity)/Math.max(1,medianFlow),1,40);
  const projectedMove=atr*Math.sqrt(equivalentBars);
  const close=Number(usable.at(-1).close);
  const structural=direction===1
    ? Math.max(...recent.map(c=>Number(c.high)))
    : Math.min(...recent.map(c=>Number(c.low)));
  const raw=close+direction*projectedMove;
  // Respect the next structural liquidity region when it lies in the projected direction.
  const price=direction===1?Math.max(structural,raw):Math.min(structural,raw);
  if(!(price>0)||!Number.isFinite(price))return null;
  return {price,capacity:Number(capacity),medianDirectionalCandleNotional:medianFlow,
    equivalentBars,atr,projectedMove,structuralReference:structural,
    zone:zone||null,method:"capacity_vs_median_directional_flow_and_median_true_range",
    source:"closed_candle_ohlcv_estimate"};
}
function estimateCapacity(candles,direction) {
  const windows=[];
  for(let i=0;i<=candles.length-12;i++){
    const total=candles.slice(i,i+12).reduce((sum,c)=>sum+directionalNotional(c,direction),0);
    if(total>0&&Number.isFinite(total))windows.push(total);
  }
  if(!windows.length)return 0;
  windows.sort((a,b)=>a-b);
  const mid=Math.floor(windows.length/2);
  return windows.length%2?windows[mid]:(windows[mid-1]+windows[mid])/2;
}
function backgroundZones(candles) {
  const recent=candles.slice(-40);
  if(recent.length<5)return null;
  const basis=recent.slice(0,-2);
  return {
    demand:Math.min(...basis.map(c=>c.low)),
    supply:Math.max(...basis.map(c=>c.high))
  };
}
function detectSupplyDemandZones(candles) {
  const rows=(candles||[]).filter(c=>Number(c.high)>0&&Number(c.low)>0&&Number(c.close)>0);
  if(rows.length<12)return {supply:[],demand:[],source:"insufficient_candles"};
  const recent=rows.slice(-120),zones={supply:[],demand:[]};
  // Confirmed local pivots: each timeframe uses only its own completed candles.
  for(let i=2;i<recent.length-2;i++){
    const c=recent[i],left=recent.slice(i-2,i),right=recent.slice(i+1,i+3);
    const high=Number(c.high),low=Number(c.low);
    if(high>Math.max(...left.map(x=>Number(x.high)))&&high>=Math.max(...right.map(x=>Number(x.high)))){
      const width=Math.max(high-low,high*.001);
      zones.supply.push({low:high-width*.35,high,formedAt:c.closeTime,kind:"pivot_supply",tested:recent.slice(i+1).some(x=>Number(x.high)>=high-width*.35&&Number(x.high)<=high)});
    }
    if(low<Math.min(...left.map(x=>Number(x.low)))&&low<=Math.min(...right.map(x=>Number(x.low)))){
      const width=Math.max(high-low,low*.001);
      zones.demand.push({low,high:low+width*.35,formedAt:c.closeTime,kind:"pivot_demand",tested:recent.slice(i+1).some(x=>Number(x.low)<=low+width*.35&&Number(x.low)>=low)});
    }
  }
  const dedupe=(list)=>list.sort((a,b)=>Date.parse(b.formedAt)-Date.parse(a.formedAt)).filter((z,i,a)=>a.findIndex(x=>Math.abs(x.low-z.low)/Math.max(z.low,1)<.0015&&Math.abs(x.high-z.high)/Math.max(z.high,1)<.0015)===i).slice(0,8);
  return {supply:dedupe(zones.supply),demand:dedupe(zones.demand),source:"confirmed_local_pivots_closed_ohlcv"};
}
function reversalStructure(candles,direction) {
  if(candles.length<8)return false;
  const last=candles.at(-1),prior=candles.slice(-7,-1);
  const bias=candleDirection(candles);
  const structureBreak=direction===1
    ? last.close>Math.max(...prior.map(c=>c.high))
    : last.close<Math.min(...prior.map(c=>c.low));
  // Require both a new-direction structure break and a matching 12-candle bias.
  return bias===direction&&structureBreak;
}
function backgroundEntryZone(candles,direction) {
  const recent=candles.slice(-40);
  if(recent.length<14)return null;
  const lows=recent.slice(0,-2).map(c=>c.low).sort((a,b)=>a-b);
  const highs=recent.slice(0,-2).map(c=>c.high).sort((a,b)=>a-b);
  if(lows.length<8||highs.length<8)return null;
  const demand={low:lows[0],high:lows[Math.max(1,Math.floor(lows.length*.25)-1)]};
  const supply={low:highs[Math.min(highs.length-1,Math.floor(highs.length*.75))],high:highs[highs.length-1]};
  return direction===1?demand:supply;
}
function seedJourneyFromSwing(candles) {
  if(!candles||candles.length<14)return null;
  const direction=candleDirection(candles);
  if(!direction)return null;
  const zone=backgroundEntryZone(candles,direction);
  if(!zone)return null;
  // Find the most recent base candle that touched the strong zone before
  // the latest 12-candle directional swing, then include its base cluster.
  const searchEnd=Math.max(0,candles.length-12);
  let touch=-1;
  for(let i=0;i<searchEnd;i++){
    const c=candles[i];
    const overlaps=direction===1
      ? c.low<=Number(zone.high)&&c.high>=Number(zone.low)
      : c.high>=Number(zone.low)&&c.low<=Number(zone.high);
    if(overlaps)touch=i;
  }
  if(touch<0)touch=0;
  let start=touch;
  while(start>0){
    const c=candles[start-1];
    const overlaps=direction===1
      ? c.low<=Number(zone.high)&&c.high>=Number(zone.low)
      : c.high>=Number(zone.low)&&c.low<=Number(zone.high);
    if(!overlaps)break;
    start--;
  }
  const swing=candles.slice(start);
  let accumulated=0,previous=null,rawAccumulated=0;
  for(const c of swing){
    const quote=Math.max(0,Number(c.quoteVolume)||0);
    const aligned=directionalNotional(c,direction);
    const opposing=Math.max(0,quote-aligned);
    rawAccumulated+=aligned;
    const movedToward=previous==null||(direction===1?c.close>=previous:c.close<=previous);
    if(movedToward)accumulated+=opposing;
    previous=c.close;
  }
  const additionalCapacity=estimateCapacity(swing,direction)||estimateCapacity(candles,direction);
  if(!(additionalCapacity>0))return null;
  const startingOccupancy=Math.max(0,accumulated);
  const capacity=startingOccupancy+additionalCapacity;
  return {
    direction,capacity,bag:startingOccupancy,rawBag:rawAccumulated,
    deliveryNotional:startingOccupancy,returnNotional:0,
    startPrice:swing[0].open,targetPrice:capacityAwareDestination(candles,direction,capacity,zone)?.price||(direction===1?Math.max(...candles.slice(-40).map(c=>c.high)):Math.min(...candles.slice(-40).map(c=>c.low))),
    startedAt:Date.parse(swing[0].openTime),swingStartTime:swing[0].openTime,
    strongZone:zone,strongZoneStartIndex:start,swingAccumulated:startingOccupancy,
    additionalSwingCapacity:additionalCapacity,capacityReachedAt:null,completed:false,
    destinationReached:false,reversalConfirmed:false,
    status:"ACTIVE SWING · SEEDED FROM STRONG ZONE",
    source:"background_candle_proxy",occupancy:startingOccupancy,
    remaining:additionalCapacity,occupancyHistory:[{
      at:candles.at(-1).closeTime,occupancy:startingOccupancy,capacity,
      increment:startingOccupancy,percent:capacity>0?startingOccupancy/capacity*100:0,
      source:"strong_zone_swing_seed"
    }],promotedFromNextBag:false
  };
}
function addCappedDelivery(j,amount,at) {
  const capacity=Math.max(0,Number(j.capacity)||0);
  const stored=Math.max(0,Number(j.deliveryNotional)||0);
  const current=clamp(stored,0,capacity);
  const priorExcess=Math.max(0,stored-capacity);
  const accepted=Math.min(Math.max(0,Number(amount)||0),Math.max(0,capacity-current));
  const excess=priorExcess+Math.max(0,(Number(amount)||0)-accepted);
  j.deliveryNotional=current+accepted;
  if(excess>0) {
    j.unaccountedFlowNotional=(Number(j.unaccountedFlowNotional)||0)+excess;
    j.unaccountedFlowEvents=(j.unaccountedFlowEvents||[]).concat([{
      at,amount:excess,source:"closed_candle_taker_volume_estimate",
      reason:"distribution_capacity_already_reached"
    }]).slice(-50);
  }
  return {accepted,excess};
}

/**
 * Independent BUY and SELL inventory ledgers.
 * These ledgers are separate from the legacy single active journey so neither
 * direction can overwrite the other. OHLCV zone overlap is explicitly an estimate.
 */
function updateBidirectionalBagLedgers(bg,candle,history,context={}) {
  if(!Array.isArray(history)||history.length<14)return;
  if(!bg.directionalBags||typeof bg.directionalBags!=="object")bg.directionalBags={};
  const closeMs=Date.parse(candle.closeTime);
  for(const direction of [1,-1]) {
    const key=direction===1?"buy":"sell";
    let ledger=bg.directionalBags[key];
    if(ledger?.lastProcessedCloseTime===candle.closeTime)continue;
    const makeBag=()=>{
      const capacity=estimateCapacity(history,direction);
      const collectionZone=backgroundEntryZone(history,direction);
      const destinationZone=backgroundEntryZone(history,-direction);
      const destination=capacityAwareDestination(history,direction,Math.max(1,capacity),collectionZone);
      return {id:key+"-"+closeMs,direction,capacity,occupancy:0,remaining:capacity,
        overflowNotional:0,successfulSaleNotional:0,returnedUnsoldNotional:0,
        sourceParticipant:direction===1?"buyers":"sellers",
        sourceSide:direction===1?"taker_buy":"taker_sell",
        sourceBreakdown:{buyerFlow:0,sellerFlow:0},
        collectionCount:0,lastCollectionAt:null,lastCollectionPrice:null,
        symbol:context.symbol||null,timeframe:context.timeframe||null,
        collectionZone,destinationZone,targetPrice:destination?.price||
          (direction===1?backgroundZones(history)?.supply:backgroundZones(history)?.demand),
        startedAt:closeMs,status:capacity>0?"COLLECTING · DIRECTIONAL MARKET FLOW":"WAITING FOR CAPACITY",
        source:"closed_candle_ohlcv_estimate",events:[]};
    };
    if(!ledger||ledger.current?.archived||(!(Number(ledger.current?.capacity)>0)&&estimateCapacity(history,direction)>0))ledger={current:makeBag(),history:ledger?.history||[],totals:ledger?.totals||{collected:0,sold:0,returned:0,overflow:0},lastProcessedCloseTime:null};
    ledger.history=Array.isArray(ledger.history)?ledger.history:[];
    ledger.totals={collected:0,sold:0,returned:0,overflow:0,...(ledger.totals||{})};
    ledger.distributing=Array.isArray(ledger.distributing)?ledger.distributing:[];
    const quote=Math.max(0,Number(candle.quoteVolume)||0);
    const buy=clamp(Number(candle.takerBuyQuote)||0,0,quote);
    const aligned=direction===1?buy:quote-buy;
    const exitFlow=direction===1?quote-buy:buy;
    // Distribute previously reversed inventory while the replacement bag
    // continues collecting aligned flow below. Use later candles only, so the
    // reversal candle cannot instantly complete its own distribution.
    for(const dist of ledger.distributing) {
      if(dist.completedAt||closeMs<=Number(dist.startedAt||0))continue;
      const processed=Math.min(Math.max(0,Number(dist.remaining)||0),exitFlow);
      if(processed>0) {
        dist.processed=(Number(dist.processed)||0)+processed;
        dist.remaining=Math.max(0,Number(dist.total)||0)-dist.processed;
        dist.progress=Number(dist.total)>0?clamp(dist.processed/Number(dist.total)*100,0,100):100;
        dist.lastUpdatedAt=candle.closeTime;
        dist.events=(dist.events||[]).concat([{at:candle.closeTime,amount:processed,remaining:dist.remaining,source:"opposing_taker_flow_estimate"}]).slice(-100);
      }
      if(dist.remaining<=0&&!dist.completedAt) {
        dist.completedAt=candle.closeTime;dist.progress=100;dist.status="DISTRIBUTION COMPLETE · ESTIMATED";
        if(dist.originalBag) {
          dist.originalBag.archived=true;dist.originalBag.completedAt=candle.closeTime;
          dist.originalBag.outcome="distributed_estimate";
          dist.originalBag.distributionProgress=100;
          ledger.history=(ledger.history||[]).concat([dist.originalBag]).slice(-100);
        }
      } else {
        dist.status="DISTRIBUTING · "+dist.progress.toFixed(1)+"%";
      }
    }
    ledger.distributing=ledger.distributing.filter(d=>!d.completedAt).concat(ledger.distributing.filter(d=>d.completedAt).slice(-20));
    const bag=ledger.current;
    if(bag&&closeMs>=Number(bag.startedAt||0)&&!bag.archived) {
      const range=Math.max(0,Number(candle.high)-Number(candle.low));
      const overlapShare=(zone)=>{
        if(!zone)return 0;
        const overlap=Math.max(0,Math.min(Number(candle.high),Number(zone.high))-Math.max(Number(candle.low),Number(zone.low)));
        const touches=overlap>0||(Number(candle.close)>=Number(zone.low)&&Number(candle.close)<=Number(zone.high))||
          (Number(candle.open)>=Number(zone.low)&&Number(candle.open)<=Number(zone.high));
        return touches?(range>0?clamp(overlap/range,0,1):1):0;
      };
      // Collection follows executed market-side flow continuously, not only
      // while price is inside the original collection zone. This prevents a
      // bag from freezing after price leaves or breaks through that zone.
      // BUY ledger counts taker-buy notional; SELL ledger counts taker-sell
      // notional. These are executed-flow estimates, not resting limit orders.
      const collectionShare=overlapShare(bag.collectionZone);
      const collectionNotional=aligned;
      const cap=Math.max(0,Number(bag.capacity)||0);
      const accepted=Math.min(collectionNotional,Math.max(0,cap-Number(bag.occupancy||0)));
      const excess=Math.max(0,collectionNotional-accepted);
      bag.occupancy=Math.min(cap,Math.max(0,Number(bag.occupancy)||0)+accepted);
      bag.remaining=Math.max(0,cap-bag.occupancy);
      bag.overflowNotional=(Number(bag.overflowNotional)||0)+excess;
      ledger.totals.collected=(Number(ledger.totals.collected)||0)+accepted;
      ledger.totals.overflow=(Number(ledger.totals.overflow)||0)+excess;
      if(accepted>0) {
        const side=direction===1?"taker_buy":"taker_sell";
        const participant=direction===1?"buyers":"sellers";
        bag.sourceBreakdown=bag.sourceBreakdown||{buyerFlow:0,sellerFlow:0};
        if(direction===1)bag.sourceBreakdown.buyerFlow+=accepted;
        else bag.sourceBreakdown.sellerFlow+=accepted;
        bag.collectionCount=(Number(bag.collectionCount)||0)+1;
        bag.lastCollectionAt=candle.closeTime;
        bag.lastCollectionPrice=Number(candle.close);
        bag.symbol=context.symbol||bag.symbol||null;
        bag.timeframe=context.timeframe||bag.timeframe||null;
        bag.events=(bag.events||[]).concat([{
          type:"collected",at:candle.closeTime,amount:accepted,price:Number(candle.close),
          symbol:context.symbol||null,timeframe:context.timeframe||null,
          participant,side,source:"directional_executed_market_flow",
          priceInsideCollectionZone:collectionShare>0
        }]).slice(-200);
      }
      const exitShare=overlapShare(bag.destinationZone);
      const sold=Math.min(bag.occupancy,exitFlow*exitShare);
      if(sold>0) {
        bag.occupancy=Math.max(0,bag.occupancy-sold);
        bag.remaining=Math.max(0,cap-bag.occupancy);
        bag.successfulSaleNotional=(Number(bag.successfulSaleNotional)||0)+sold;
        ledger.totals.sold=(Number(ledger.totals.sold)||0)+sold;
        bag.events.push({type:"partial_delivery_estimate",at:candle.closeTime,amount:sold,remaining:bag.occupancy,source:"destination_zone_opposing_flow_estimate"});
      }
      const reversal=bag.occupancy>0&&reversalStructure(history,-direction);
      if(reversal) {
        const returned=Math.max(0,Number(bag.occupancy)||0);
        ledger.distributing.push({
          id:bag.id+"-distribution-"+closeMs,direction,startedAt:closeMs,
          total:returned,processed:0,remaining:returned,progress:0,
          status:"DISTRIBUTION STARTED · 0%",
          source:"confirmed_structure_reversal_then_opposing_taker_flow",
          originalBag:bag,events:[{at:candle.closeTime,amount:returned,source:"confirmed_structure_reversal"}]
        });
        bag.distributionStartedAt=candle.closeTime;
        bag.distributionTotal=returned;
        bag.events.push({type:"distribution_started",at:candle.closeTime,amount:returned,source:"confirmed_structure_reversal"});
        // Keep the previous bag visible in its distribution record and begin a
        // fresh collection bag immediately; both processes now run together.
        ledger.current=makeBag();
      }
      const soldOut=!reversal&&bag.occupancy<=0&&bag.successfulSaleNotional>0;
      if(soldOut) {
        bag.archived=true;bag.completedAt=candle.closeTime;
        bag.outcome="delivered";
        ledger.history=(ledger.history||[]).concat([bag]).slice(-100);
        ledger.current=makeBag();
      } else if(!reversal) {
        bag.status=bag.remaining<=0?"CAPACITY FULL · AWAITING OPPOSING FLOW / REVERSAL":
          bag.successfulSaleNotional>0?"PARTIALLY DELIVERED · COLLECTING MORE FLOW":"COLLECTING · DIRECTIONAL MARKET FLOW";
      }
    }
    ledger.lastProcessedCloseTime=candle.closeTime;
    ledger.updatedAt=candle.closeTime;
    bg.directionalBags[key]=ledger;
  }
}

function buildForwardScenario(bg,candle,history,context={}) {
  const rows=(history||[]).filter(c=>Number(c.high)>0&&Number(c.low)>0&&Number(c.close)>0);
  if(rows.length<16)return null;
  const recent=rows.slice(-24),last=recent.at(-1),prior=recent.at(-2);
  const ranges=[];
  for(let i=1;i<recent.length;i++){
    const c=recent[i],p=recent[i-1];
    const tr=Math.max(Number(c.high)-Number(c.low),Math.abs(Number(c.high)-Number(p.close)),Math.abs(Number(c.low)-Number(p.close)));
    if(tr>0&&Number.isFinite(tr))ranges.push(tr);
  }
  if(ranges.length<10)return null;
  const atr=ranges.slice(-14).reduce((a,b)=>a+b,0)/Math.min(14,ranges.length);
  const short=recent.slice(-12),previous=recent.slice(-24,-12);
  const direction=candleDirection(short),priorDirection=previous.length>=8?candleDirection(previous):0;
  const quote=short.reduce((sum,c)=>sum+Math.max(0,Number(c.quoteVolume)||0),0);
  const buys=short.reduce((sum,c)=>sum+clamp(Number(c.takerBuyQuote)||0,0,Math.max(0,Number(c.quoteVolume)||0)),0);
  const buyerShare=quote>0?buys/quote:0.5;
  const corroborates=direction===1?buyerShare>=0.52:direction===-1?buyerShare<=0.48:false;
  const stableTrend=direction!==0&&priorDirection===direction;
  const pressure=stableTrend&&corroborates?(direction===1?"upward_pressure":"downward_pressure"):"mixed_pressure";
  const close=Number(last.close),horizonBars=3;
  const timeframeMs=Number(TF_MS[context.timeframe])||60000;
  const radius=atr*Math.sqrt(horizonBars)*1.15;
  const drift=pressure==="upward_pressure"?atr*0.35:pressure==="downward_pressure"?-atr*0.35:0;
  const center=close+drift;
  const lows=recent.slice(0,-1).map(c=>Number(c.low)).filter(Number.isFinite);
  const highs=recent.slice(0,-1).map(c=>Number(c.high)).filter(Number.isFinite);
  const scenario={
    id:String(context.symbol||"")+"|"+String(context.timeframe||"")+"|"+String(candle.closeTime),
    symbol:context.symbol||null,timeframe:context.timeframe||null,
    createdAt:candle.closeTime,asOfPrice:close,
    horizonBars,validUntil:new Date(Date.parse(candle.closeTime)+timeframeMs*horizonBars).toISOString(),
    pressure,priorTrend:priorDirection,currentTrend:direction,
    observedBuyerShare:buyerShare,
    expectedRange:{low:Math.max(0,close-radius),high:close+radius},
    centerEstimate:Math.max(0,center),
    conditionalScenarios:{
      continuation:{low:Math.max(0,center-radius*0.75),high:center+radius*0.75,condition:pressure==="mixed_pressure"?"Requires clearer trend and flow agreement":"Current trend and recent flow remain aligned"},
      counterMove:{low:Math.max(0,close-Math.max(atr,radius*0.55)),high:close+Math.max(atr,radius*0.55),condition:"A move against the recent trend develops"},
      rangeBound:{low:Math.max(0,close-atr*0.65),high:close+atr*0.65,condition:"Price remains within recent volatility"}
    },
    recentSupport:lows.length?Math.min(...lows):null,
    recentResistance:highs.length?Math.max(...highs):null,
    atrEstimate:atr,
    evidence:{completedCandles:recent.length,trendAgreement:stableTrend,buyerShare:buyerShare,flowCorroboratesTrend:corroborates},
    source:"completed_candle_ohlcv_scenario_model",
    status:"FORWARD_SCENARIO · NOT A TRADE SIGNAL",
    disclaimer:"A conditional educational projection from past completed candles. It is uncertain and must not be treated as a price promise or trading instruction."
  };
  const historyList=Array.isArray(bg.forwardScenarioHistory)?bg.forwardScenarioHistory:[];
  for(const old of historyList){
    if(!old.evaluatedAt&&Date.parse(candle.closeTime)>=Date.parse(old.validUntil)){
      const actual=Number(candle.close),low=Number(old.expectedRange?.low),high=Number(old.expectedRange?.high),centerOld=Number(old.centerEstimate);
      old.evaluatedAt=candle.closeTime;
      old.outcome={observedClose:actual,withinExpectedRange:actual>=low&&actual<=high,
        absoluteCenterError:Number.isFinite(centerOld)?Math.abs(actual-centerOld):null,
        centerErrorPercent:centerOld>0?Math.abs(actual-centerOld)/centerOld*100:null};
    }
  }
  bg.forwardScenarioHistory=historyList.slice(-119).concat([scenario]).slice(-120);
  const evaluated=bg.forwardScenarioHistory.filter(x=>x.outcome).slice(-30);
  bg.forwardScenarioEvaluation={evaluatedCount:evaluated.length,
    withinRangeCount:evaluated.filter(x=>x.outcome.withinExpectedRange).length,
    rangeContainmentRate:evaluated.length?evaluated.filter(x=>x.outcome.withinExpectedRange).length/evaluated.length:null,
    lastEvaluatedAt:evaluated.at(-1)?.evaluatedAt||null,
    source:"recorded_forward_scenario_vs_later_closed_candle"};
  return scenario;
}

function processBackgroundCandle(bg,candle,history,parentDirection,context={}) {
  const closeMs=Date.parse(candle.closeTime);
  bg.forwardScenario=buildForwardScenario(bg,candle,history,context)||bg.forwardScenario||null;
  updateBidirectionalBagLedgers(bg,candle,history,context);
  const previous=bg.lastClose;
  const zones=backgroundZones(history);
  bg.mainDistributions=Array.isArray(bg.mainDistributions)?bg.mainDistributions:[];
  // Recover every completed reversal journey into a durable distribution queue.
  // Do not rely on a journey flag: older worker versions may have set that flag
  // without persisting the queue record. A stable id makes this migration idempotent.
  const prior=bg.journey;
  if(prior?.completed&&prior.completionReason==="confirmed_market_reversal") {
    const amount=Math.max(0,Number(prior.returnedUnsoldNotional)||Number(prior.occupancy)||0);
    const distributionId="main-"+String(prior.startedAt||prior.capacityReachedAt||"legacy");
    const alreadyQueued=bg.mainDistributions.some(d=>d.id===distributionId);
    if(amount>0&&!alreadyQueued) {
      const completedAt=Date.parse(prior.outcomeArchivedAt||prior.completedAt||prior.capacityReachedAt||candle.closeTime);
      bg.mainDistributions.push({
        id:distributionId,direction:Number(prior.direction)||1,
        startedAt:Number.isFinite(completedAt)?completedAt:closeMs,
        total:amount,processed:0,remaining:amount,progress:0,
        status:"DISTRIBUTION STARTED · 0%",
        source:"recovered_completed_reversal_using_saved_returned_notional",
        recoveredAt:candle.closeTime
      });
      prior.distributionStartedAt=prior.distributionStartedAt||candle.closeTime;
      prior.distributionTotal=amount;
      prior.distributionQueueId=distributionId;
    }
  }
  // Distribution uses opposing taker-side candle flow while the replacement
  // journey independently collects its own directional flow.
  for(const dist of bg.mainDistributions) {
    if(dist.completedAt||closeMs<=Number(dist.startedAt||0))continue;
    const q=Math.max(0,Number(candle.quoteVolume)||0);
    const buy=clamp(Number(candle.takerBuyQuote)||0,0,q);
    const opposing=Number(dist.direction)===1?q-buy:buy;
    const amount=Math.min(Math.max(0,Number(dist.remaining)||0),opposing);
    if(amount>0) {
      dist.processed=(Number(dist.processed)||0)+amount;
      dist.remaining=Math.max(0,Number(dist.total)||0)-dist.processed;
      dist.progress=Number(dist.total)>0?clamp(dist.processed/Number(dist.total)*100,0,100):100;
      dist.lastUpdatedAt=candle.closeTime;
    }
    if(dist.remaining<=0) {
      dist.completedAt=candle.closeTime;dist.progress=100;
      dist.status="DISTRIBUTION COMPLETE · ESTIMATED";
    } else dist.status="DISTRIBUTING · "+dist.progress.toFixed(1)+"%";
  }
  bg.mainDistributions=bg.mainDistributions.slice(-30);
  // Keep both local supply and demand maps for this timeframe, irrespective
  // of the current bag direction. Parent trend is context, never an override.
  bg.zoneMap=detectSupplyDemandZones(history);
  bg.marketContext={localDirection:candleDirection(history),parentDirection:parentDirection||0,
    alignment:!parentDirection?"NO_PARENT_CONTEXT":candleDirection(history)===parentDirection?"ALIGNED":"COUNTER_TREND",
    updatedAt:candle.closeTime,source:"timeframe_independent_closed_ohlcv"};
  if(!bg.journey && !bg.nextBag) {
    const direction=candleDirection(history);
    const capacity=direction?estimateCapacity(history,direction):0;
    if(direction&&capacity>0&&zones) {
      const nextDirection=-direction;
      const nextCapacity=estimateCapacity(history,nextDirection);
      const nextZone=backgroundEntryZone(history,nextDirection);
      bg.nextBag={direction:nextDirection,capacity:nextCapacity,remainingEstimate:nextCapacity,
        raw:0,occupancy:0,remaining:nextCapacity,startedAt:closeMs,collectionZone:nextZone,
        targetPrice:nextDirection===1?zones.supply:zones.demand,contributions:[],
        reversalConfirmed:false,capacityLockedAtStart:true,
        status:nextZone?"COLLECTING · FIXED CAPACITY":"WAITING FOR COLLECTION ZONE",
        source:"background_candle_proxy"};
      bg.journey={direction,capacity,bag:0,rawBag:0,deliveryNotional:0,returnNotional:0,
        startPrice:candle.open,targetPrice:capacityAwareDestination(history,direction,capacity,direction===1?zones.demand:zones.supply)?.price||(direction===1?zones.supply:zones.demand),
        startedAt:closeMs,capacityReachedAt:null,completed:false,destinationReached:false,
        status:"COLLECTING",source:"background_candle_proxy",occupancy:0,remaining:capacity};
      bg.events=(bg.events||[]).concat([{type:"journey_started",at:candle.closeTime,direction,source:"candle_proxy"}]).slice(-100);
    }
  }
  const j=bg.journey;
  // Upgrade existing journeys: create their carried next bag once, using a fixed estimate.
  if(j&&!j.completed&&!bg.nextBag) {
    const nextDirection=-j.direction;
    const nextCapacity=estimateCapacity(history,nextDirection);
    const collectionZone=backgroundEntryZone(history,nextDirection);
    bg.nextBag={direction:nextDirection,capacity:nextCapacity,remainingEstimate:nextCapacity,
      raw:0,occupancy:0,remaining:nextCapacity,startedAt:Number(j.startedAt)||closeMs,
      collectionZone,targetPrice:nextDirection===1?zones?.supply:j.targetPrice,
      contributions:[],reversalConfirmed:false,capacityLockedAtStart:true,
      status:collectionZone?"COLLECTING · FIXED CAPACITY":"WAITING FOR COLLECTION ZONE",
      source:"background_candle_proxy"};
  }
  if(j&&!j.completed&&closeMs>=Number(j.startedAt||0)) {
    const quote=Math.max(0,Number(candle.quoteVolume)||0);
    const buy=clamp(Number(candle.takerBuyQuote)||0,0,quote);
    const aligned=j.direction===1?buy:quote-buy;
    const opposing=quote-aligned;
    const movedToward=previous==null?true:(j.direction===1?candle.close>=previous:candle.close<=previous);
    const priorOccupancy=Number(j.occupancy)||0;
    j.rawBag=(Number(j.rawBag)||0)+aligned;
    // Current-bag progress follows the journey-aligned executed taker flow
    // on every completed candle. Do not require the candle close to move in
    // the journey direction; that price-direction gate caused valid flow to
    // be discarded and left freshly promoted bags frozen at zero.
    addCappedDelivery(j,aligned,candle.closeTime);
    if(!movedToward)j.returnNotional=(Number(j.returnNotional)||0)+opposing;
    j.occupancy=clamp(Number(j.deliveryNotional)||0,0,Number(j.capacity)||0);
    j.bag=j.occupancy;
    j.remaining=Math.max(0,(Number(j.capacity)||0)-j.occupancy);
    const occupancyIncrement=Math.max(0,j.occupancy-priorOccupancy);
    if(occupancyIncrement>0){
      j.occupancyHistory=(j.occupancyHistory||[]).concat([{
        at:candle.closeTime,occupancy:j.occupancy,capacity:Number(j.capacity)||0,
        increment:occupancyIncrement,percent:Number(j.capacity)>0?j.occupancy/Number(j.capacity)*100:0,
        source:"closed_candle_taker_volume_estimate"
      }]).slice(-100);
    }
    const full=j.capacity>0&&j.occupancy>=j.capacity*.999;
    const target=Number(j.targetPrice)||0;
    const wickTouched=target>0&&(j.direction===1?Number(candle.high)>=target:Number(candle.low)<=target);
    const closeAccepted=target>0&&(j.direction===1?Number(candle.close)>=target:Number(candle.close)<=target);
    // Record a target-region liquidity/structure observation even when the
    // bag is not full. OHLCV only gives candle-level activity, not exact orders
    // resting or executed at the target, so this is explicitly an estimate.
    if(wickTouched) {
      const observations=j.destinationLiquidityObservations||[];
      const last=observations[observations.length-1];
      if(!last||last.at!==candle.closeTime) {
        observations.push({
          at:candle.closeTime,targetPrice:target,direction:j.direction,
          event:closeAccepted?"CLOSE_ACCEPTANCE_BEYOND_TARGET":"WICK_SWEEP_OF_TARGET_REGION",
          candleHigh:Number(candle.high)||0,candleLow:Number(candle.low)||0,
          candleClose:Number(candle.close)||0,
          candleQuoteVolume:Math.max(0,Number(candle.quoteVolume)||0),
          bagProgress:Number(j.capacity)>0?Math.min(100,Number(j.occupancy)/Number(j.capacity)*100):0,
          source:"closed_candle_ohlcv_estimate"
        });
        j.destinationLiquidityObservations=observations.slice(-50);
      }
    }
    const reached=closeAccepted;
    j.destinationReached=!!j.destinationReached||reached;
    // A full bag may finish either by reaching its destination or by a
    // confirmed structure reversal. Without this second exit, a full bag can
    // remain locked forever when price turns before touching the target.
    const reversalConfirmed=full&&reversalStructure(history,-j.direction);
    j.reversalConfirmed=!!j.reversalConfirmed||!!reversalConfirmed;
    if(full&&!j.capacityReachedAt)j.capacityReachedAt=candle.closeTime;
    j.status=j.destinationReached&&!full?"DESTINATION TOUCHED · BAG "+(Number(j.capacity)>0?(Number(j.occupancy)/Number(j.capacity)*100).toFixed(1):"0")+"% PROCESSED · MONITORING LIQUIDITY / MARKET SHIFT":
      full&&j.destinationReached?"JOURNEY COMPLETE · DESTINATION REACHED":
      full&&j.reversalConfirmed?"JOURNEY COMPLETE · REVERSAL CONFIRMED":
      full?"BAG FULL · NEXT BAG COLLECTION ACTIVE":"PROCESSING BAG";
    // Start observing the next bag as soon as the current capacity is filled.
    // Keep the full current bag frozen until its destination or reversal confirms.
    if(full&&!bg.nextBag) {
      const nextDirection=-j.direction;
      const nextCapacity=estimateCapacity(history,nextDirection);
      const collectionZone=backgroundEntryZone(history,nextDirection);
      bg.nextBag={direction:nextDirection,capacity:nextCapacity,remainingEstimate:nextCapacity,raw:0,occupancy:0,remaining:nextCapacity,
        startedAt:closeMs,collectionZone,targetPrice:nextDirection===1?zones.supply:zones.demand,
        contributions:[],reversalConfirmed:false,capacityLockedAtStart:true,
        status:collectionZone?"COLLECTING · FIXED CAPACITY":"WAITING FOR COLLECTION ZONE",
        source:"background_candle_proxy"};
    }
    if(full&&(j.destinationReached||j.reversalConfirmed)) {
      j.completed=true;
      j.completionReason=j.destinationReached?"destination_reached":"confirmed_market_reversal";
      const completedAmount=Math.min(Number(j.capacity)||0,Math.max(0,Number(j.occupancy)||0));
      const completedOverflow=Math.max(0,Number(j.unaccountedFlowNotional)||0);
      if(j.completionReason==="confirmed_market_reversal"&&!j.distributionStartedAt) {
        const distAmount=completedAmount;
        if(distAmount>0)bg.mainDistributions.push({id:"main-"+String(j.startedAt||closeMs),
          direction:Number(j.direction)||1,startedAt:closeMs,total:distAmount,processed:0,
          remaining:distAmount,progress:0,status:"DISTRIBUTION STARTED · 0%",
          source:"opposing_taker_flow_estimate"});
        j.distributionStartedAt=candle.closeTime;j.distributionTotal=distAmount;
      }
      if(!j.outcomeArchivedAt){
        bg.totalOverflowNotional=(Number(bg.totalOverflowNotional)||0)+completedOverflow;
        if(j.completionReason==="destination_reached"){
          j.successfulSaleNotional=completedAmount;
          j.returnedUnsoldNotional=0;
          bg.totalSuccessfulSaleNotional=(Number(bg.totalSuccessfulSaleNotional)||0)+completedAmount;
          bg.lastBagOutcome={outcome:"sold",amount:completedAmount,overflow:completedOverflow,at:candle.closeTime,reason:j.completionReason,source:"closed_candle_ohlcv_estimate"};
        }else{
          j.successfulSaleNotional=0;
          j.returnedUnsoldNotional=completedAmount;
          bg.totalReturnedUnsoldNotional=(Number(bg.totalReturnedUnsoldNotional)||0)+completedAmount;
          bg.lastBagOutcome={outcome:"returned_unsold",amount:completedAmount,overflow:completedOverflow,at:candle.closeTime,reason:j.completionReason,source:"closed_candle_ohlcv_estimate"};
        }
        j.outcomeArchivedAt=candle.closeTime;
      }
      bg.events=(bg.events||[]).concat([{
        type:"journey_completed",at:candle.closeTime,reason:j.completionReason,
        amount:completedAmount,overflow:completedOverflow,outcome:bg.lastBagOutcome.outcome,source:"candle_proxy"
      }]).slice(-100);
    }
  }
  if(bg.nextBag&&closeMs>=Number(bg.nextBag.startedAt||0)) {
    const nb=bg.nextBag,quote=Math.max(0,Number(candle.quoteVolume)||0);
    const buy=clamp(Number(candle.takerBuyQuote)||0,0,quote);
    const aligned=nb.direction===1?buy:quote-buy;
    const zone=nb.collectionZone;
    // OHLCV cannot isolate exact trades inside a zone. Requiring the whole
    // candle range to stay inside the zone can leave collection stuck at zero.
    // Accept candles that overlap the zone and prorate aligned quote volume by
    // the fraction of the candle's price range overlapping it. This is an
    // estimate, not exact trade-by-trade volume.
    const candleRange=Math.max(0,Number(candle.high)-Number(candle.low));
    const overlap=zone?Math.max(0,Math.min(Number(candle.high),Number(zone.high))-Math.max(Number(candle.low),Number(zone.low))):0;
    const touchesZone=!!zone&&(
      overlap>0 ||
      (Number(candle.close)>=Number(zone.low)&&Number(candle.close)<=Number(zone.high)) ||
      (Number(candle.open)>=Number(zone.low)&&Number(candle.open)<=Number(zone.high))
    );
    const zoneShare=touchesZone?(candleRange>0?clamp(overlap/candleRange,0,1):1):0;
    const fixedCapacity=Math.max(0,Number(nb.capacity)||0);
    // Start collecting from qualifying directional flow immediately; a
    // price-zone touch is context, not a gate that can freeze the next bag.
    if(aligned>0&&Number(nb.raw)<fixedCapacity) {
      const amount=Math.min(aligned,Math.max(0,fixedCapacity-(Number(nb.raw)||0)));
      nb.raw=(Number(nb.raw)||0)+amount;
      nb.contributions=(nb.contributions||[]).concat([{
        at:candle.closeTime,price:candle.close,amount,total:nb.raw,source:"closed_candle_taker_volume_estimate"
      }]).slice(-20);
    }
    nb.capacity=fixedCapacity;
    nb.occupancy=Math.min(fixedCapacity,Number(nb.raw)||0);
    nb.raw=nb.occupancy;
    nb.remaining=Math.max(0,fixedCapacity-nb.occupancy);
    nb.remainingEstimate=nb.remaining;
    const reversal=reversalStructure(history,nb.direction);
    nb.reversalConfirmed=!!nb.reversalConfirmed||!!reversal;
    nb.capacityProgress= fixedCapacity>0?Math.min(100,Number(nb.raw)/fixedCapacity*100):0;
    nb.destinationModel=capacityAwareDestination(history,nb.direction,Math.max(1,fixedCapacity),nb.collectionZone);
    if(nb.destinationModel)nb.targetPrice=nb.destinationModel.price;
    nb.status=!zone?"WAITING FOR COLLECTION ZONE":reversal?"REVERSAL CONFIRMED · FINALIZING BAG":"COLLECTING · CAPACITY GROWS UNTIL REVERSAL";
    // A destination-confirmed full bag rolls into its already-observed opposite-side
    // journey immediately. A structural reversal can also promote once collection
    // has begun. This avoids leaving a completed bag frozen while waiting for a
    // second reversal signal after its destination has already been accepted.
    const destinationRollover=!!(bg.journey?.completed&&bg.journey?.completionReason==="destination_reached");
    if((nb.reversalConfirmed||destinationRollover)&&zones&&bg.journey?.completed) {
      const accumulated=Number(nb.raw)||0;
      const additionalCapacity=estimateCapacity(history,nb.direction);
      const capacity=accumulated+Math.max(0,additionalCapacity);
      nb.accumulatedAtReversal=accumulated;
      nb.additionalSwingCapacity=Math.max(0,additionalCapacity);
      nb.totalSwingCapacity=capacity;
      nb.occupancy=accumulated;nb.remaining=Math.max(0,additionalCapacity);
      nb.reversalConfirmedAt=candle.closeTime;
      bg.journey={direction:nb.direction,capacity,bag:accumulated,rawBag:accumulated,
        occupancy:accumulated,remaining:Math.max(0,additionalCapacity),
        deliveryNotional:accumulated,returnNotional:0,startPrice:candle.close,
        targetPrice:capacityAwareDestination(history,nb.direction,capacity,nb.collectionZone)?.price||nb.targetPrice||(nb.direction===1?zones.supply:zones.demand),
        destinationModel:capacityAwareDestination(history,nb.direction,capacity,nb.collectionZone),
        startedAt:closeMs,swingStartTime:nb.collectionZone?.startTime||nb.startedAt,
        capacityReachedAt:null,completed:false,destinationReached:false,
        occupancyHistory:[{at:candle.closeTime,occupancy:accumulated,capacity,
          increment:accumulated,percent:capacity>0?accumulated/capacity*100:0,
          source:"reversal_zone_accumulation"}],
        status:destinationRollover?"NEW JOURNEY ACTIVE · DESTINATION ROLLOVER":"ACTIVE SWING · ACCUMULATED AMOUNT + REMAINING CAPACITY",
        source:"background_candle_proxy",promotedFromNextBag:true,
        swingAccumulated:accumulated,additionalSwingCapacity:Math.max(0,additionalCapacity),
        finalizedCollection:{amount:accumulated,at:candle.closeTime,reason:destinationRollover?"destination_reached_rollover":"confirmed_market_reversal",contributions:nb.contributions||[]}};
      bg.events=(bg.events||[]).concat([{type:"next_bag_promoted",at:candle.closeTime,capacity,reversalConfirmed:!!nb.reversalConfirmed,destinationRollover,source:"candle_proxy"}]).slice(-100);
      // Prepare the following bag in the same transaction so the dashboard's
      // next-collection/total-capacity figure also rolls forward immediately.
      const followingDirection=-nb.direction;
      const followingCapacity=estimateCapacity(history,followingDirection);
      const followingZone=backgroundEntryZone(history,followingDirection);
      bg.nextBag={direction:followingDirection,capacity:followingCapacity,
        remainingEstimate:followingCapacity,raw:0,occupancy:0,remaining:followingCapacity,
        startedAt:closeMs,collectionZone:followingZone,
        targetPrice:followingDirection===1?zones.supply:zones.demand,
        contributions:[],reversalConfirmed:false,capacityLockedAtStart:true,
        status:followingZone?"COLLECTING · FIXED CAPACITY":"WAITING FOR COLLECTION ZONE",
        source:"background_candle_proxy"};
    }
  }
  bg.lastClose=candle.close;
  bg.lastProcessedOpenTime=candle.openTime;
  bg.lastProcessedCloseTime=candle.closeTime;
  bg.status=bg.nextBag?.status||(bg.journey?.completed?"JOURNEY COMPLETE · NEXT BAG OBSERVATION":bg.journey?.status||bg.status||"OBSERVING");
  bg.updatedAt=new Date().toISOString();
  return bg;
}
async function fetchTimeframeCandles(symbol,interval) {
  const url=new URL("https://api.binance.com/api/v3/klines");
  url.searchParams.set("symbol",symbol);
  url.searchParams.set("interval",interval);
  url.searchParams.set("limit","180");
  const response=await fetch(url,{headers:{"accept":"application/json"}});
  if(!response.ok)throw new Error(symbol+" "+interval+" candle HTTP "+response.status);
  const rows=await response.json();
  if(!Array.isArray(rows))throw new Error("Unexpected candle response for "+symbol+" "+interval);
  return rows.filter(k=>Number(k[6])<Date.now()).map(candleFromBinance);
}
async function recordBackgroundTimeframes() {
  const {data:tracked,error:trackedError}=await admin
    .from("john_timeframe_states").select("symbol");
  if(trackedError)throw trackedError;
  const symbols=[...new Set(["BTCUSDT",...(tracked||[]).map(x=>String(x.symbol||"").toUpperCase())])]
    .filter(x=>SYMBOL.test(x));
  let saved=0,failed=0,processed=0,archiveRows=0;
  const errors=[];
  for(const symbol of symbols) {
    const fetched=await Promise.allSettled([...INTERVALS].map(async interval=>({
      interval,candles:await fetchTimeframeCandles(symbol,interval)
    })));
    const marketData={};
    for(let i=0;i<fetched.length;i++){
      const result=fetched[i];
      if(result.status==="fulfilled")marketData[result.value.interval]=result.value.candles;
      else {failed++;errors.push(String(result.reason?.message||result.reason).slice(0,180));}
    }
    const {data:existingRows,error:readError}=await admin.from("john_timeframe_states")
      .select("timeframe,state").eq("symbol",symbol).eq("model_version","john-v2");
    if(readError){failed+=Object.keys(marketData).length;errors.push(readError.message);continue;}
    const stateByTf=new Map((existingRows||[]).map(row=>[row.timeframe,row.state||{}]));
    const parentDirections={};
    for(const interval of INTERVALS){
      const parent=TIMEFRAME_PARENT[interval],parentCandles=parent?marketData[parent]:null;
      parentDirections[interval]=parentCandles?candleDirection(parentCandles):0;
    }
    for(const interval of INTERVALS) {
      const candles=marketData[interval];
      if(!candles?.length)continue;
      const existing=stateByTf.get(interval)||{};
      const bg={...(existing.backgroundJohn||{})};
      const archiveReady=!!existing.backgroundRecorder?.archiveInitializedAt;
      const lastArchive=existing.backgroundRecorder?.closeTime||null;
      const archive=archiveReady&&lastArchive
        ? candles.filter(c=>Date.parse(c.closeTime)>Date.parse(lastArchive))
        : candles;
      if(archive.length) {
        const rows=archive.map(c=>({
          symbol,timeframe:interval,open_time:c.openTime,close_time:c.closeTime,candle:c
        }));
        const {error:archiveError}=await admin.from("john_background_candles")
          .upsert(rows,{onConflict:"symbol,timeframe,open_time"});
        if(archiveError){failed++;errors.push(symbol+" "+interval+" archive: "+archiveError.message);}
        else archiveRows+=rows.length;
      }
      let newCandles=[];
      const firstInitialization=!bg.replaySeeded;
      // A user-approved fresh reset is seeded from the active timeframe's own
      // strong-zone swing. The fetched history is consumed once, not replayed
      // again as fresh volume after seeding.
      if(bg.resetAt&&!bg.swingSeedVersion){
        const seeded=seedJourneyFromSwing(candles);
        if(seeded){
          bg.journey=seeded;
          bg.swingSeedVersion=1;
          bg.swingSeededAt=new Date().toISOString();
          bg.lastProcessedOpenTime=candles.at(-1).openTime;
          bg.lastProcessedCloseTime=candles.at(-1).closeTime;
          bg.lastClose=candles.at(-1).close;
          bg.status="ACTIVE SWING · SEEDED FROM STRONG ZONE";
          newCandles=[];
        } else {
          bg.swingSeedPending=true;
          bg.swingSeedReason="Insufficient candles or no measurable remaining swing capacity";
        }
      }
      if(firstInitialization) {
        const first=candles[0];
        bg.lastProcessedOpenTime=first.openTime;
        bg.lastProcessedCloseTime=first.closeTime;
        bg.lastClose=first.close;
        bg.initializedAt=new Date().toISOString();
        bg.source="background_candle_proxy";
        bg.status="REPLAYING RECENT CANDLE HISTORY";
        newCandles=candles.slice(1);
      } else {
        newCandles=candles.filter(c=>Date.parse(c.closeTime)>Date.parse(bg.lastProcessedCloseTime));
        const earliest=Date.parse(candles[0].openTime);
        if(newCandles.length && Date.parse(bg.lastProcessedCloseTime)<earliest-TF_MS[interval]) {
          bg.dataGapDetected=true;
          bg.dataGapAt=new Date().toISOString();
        }
      }
      for(const candle of newCandles) {
        const history=candles.filter(c=>Date.parse(c.closeTime)<=Date.parse(candle.closeTime));
        const parentTf=TIMEFRAME_PARENT[interval];
        const parentHistory=parentTf&&marketData[parentTf]
          ? marketData[parentTf].filter(c=>Date.parse(c.closeTime)<=Date.parse(candle.closeTime))
          : [];
        const parentDirection=candleDirection(parentHistory);
        processBackgroundCandle(bg,candle,history,parentDirection,{symbol,timeframe:interval});
        processed++;
      }
      // Seed a current forward scenario from the latest completed candle even
      // when this timeframe has not closed a new candle during this worker run.
      // This prevents higher timeframes from remaining blank simply because
      // their next candle has not closed yet.
      if(!bg.forwardScenario&&candles.length>=16) {
        bg.forwardScenario=buildForwardScenario(bg,candles.at(-1),candles,{symbol,timeframe:interval})||null;
      }
      if(firstInitialization)bg.replaySeeded=true;
      // Seeded journeys are installed without replaying old candles, so
      // processBackgroundCandle may not run on that initialization pass.
      // Always create the opposite-side carry bag here for every timeframe.
      if(bg.journey&&!bg.journey.completed&&!bg.nextBag) {
        const nextDirection=-Number(bg.journey.direction);
        const nextCapacity=estimateCapacity(candles,nextDirection);
        const collectionZone=backgroundEntryZone(candles,nextDirection);
        const destinationModel=capacityAwareDestination(candles,nextDirection,Math.max(1,nextCapacity),collectionZone);
        const structuralZones=backgroundZones(candles);
        bg.nextBag={direction:nextDirection,capacity:nextCapacity,remainingEstimate:nextCapacity,
          raw:0,occupancy:0,remaining:nextCapacity,startedAt:Date.parse(bg.lastProcessedCloseTime||candles.at(-1).closeTime),
          collectionZone,targetPrice:destinationModel?.price||(nextDirection===1?structuralZones?.supply:structuralZones?.demand),
          destinationModel,contributions:[],reversalConfirmed:false,capacityLockedAtStart:true,
          status:collectionZone?"COLLECTING · CAPACITY GROWS UNTIL REVERSAL":"WAITING FOR COLLECTION ZONE",
          source:"background_candle_proxy"};
      }
      // Keep the estimated carry capacity fixed; only collected contents change.
      if(bg.nextBag) {
        const nb=bg.nextBag;
        const fixedCapacity=Math.max(0,Number(nb.capacity)||0);
        nb.occupancy=Math.min(fixedCapacity,Math.max(0,Number(nb.raw)||0));
        nb.raw=nb.occupancy;
        nb.remaining=Math.max(0,fixedCapacity-nb.occupancy);
        nb.remainingEstimate=nb.remaining;
        if(!nb.reversalConfirmed)nb.status=!nb.collectionZone
          ?"WAITING FOR COLLECTION ZONE"
          :nb.remaining<=0?"BAG FULL · WAITING FOR REVERSAL":"COLLECTING · CAPACITY GROWS UNTIL REVERSAL";
      }
      if(!bg.journey&&!bg.nextBag)bg.status="WAITING FOR DIRECTION / CAPACITY";
      const latest=candles.at(-1);
      const nextState={
        ...existing,
        backgroundRecorder:{
          source:"binance_closed_ohlcv",
          openTime:latest.openTime,closeTime:latest.closeTime,
          recordedCandles:Number(existing.backgroundRecorder?.recordedCandles||0)+archive.length,
          archivedCandles:Number(existing.backgroundRecorder?.archivedCandles||0)+archive.length,
          archiveInitializedAt:existing.backgroundRecorder?.archiveInitializedAt||new Date().toISOString(),
          recordedAt:new Date().toISOString()
        },
        backgroundJohn:bg
      };
      const {error:saveError}=await admin.from("john_timeframe_states").upsert({
        symbol,timeframe:interval,model_version:"john-v2",state:nextState,
        replay_status:existing.replay_status||"not_started",
        replay_source:existing.replay_source||"live_only",
        candles_processed:existing.candles_processed||0,
        last_market_event_at:latest.closeTime,
        last_saved_at:new Date().toISOString(),updated_at:new Date().toISOString()
      },{onConflict:"symbol,timeframe,model_version"});
      if(saveError){failed++;errors.push(symbol+" "+interval+" state: "+saveError.message);}
      else saved++;
    }
  }
  return {
    symbols:symbols.length,timeframes:INTERVALS.size,
    archivedCandles:archiveRows,statesSaved:saved,backgroundCandlesProcessed:processed,
    failed,errors:errors.slice(0,8),
    engine:"background_candle_proxy",
    note:"Estimated OHLCV/taker-volume simulation; not exchange-wide order flow or a live trading signal."
  };
}


function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  if (!admin) return json({ error: "Create a dedicated Supabase secret API key named john_worker before enabling the scheduler." }, 503);

  const supplied = req.headers.get("x-john-worker-token") || "";
  const { data: authorized, error: authError } = await admin.rpc("john_worker_token_matches", {
    p_token: supplied
  });
  if (authError || authorized !== true) return json({ error: "Unauthorized" }, 401);

  let backgroundRecording;
  try {
    backgroundRecording = await recordBackgroundTimeframes();
  } catch (error) {
    backgroundRecording = { error: String(error?.message || error).slice(0, 300) };
  }

  const { data: claimed, error: claimError } = await admin.rpc("john_claim_replay_job_v2", {
    p_lease_seconds: 150
  });
  if (claimError) return json({ error: "Could not claim replay job", detail: claimError.message }, 502);
  const job = Array.isArray(claimed) ? claimed[0] : null;
  if (!job) return json({ status: "idle", message: "No queued historical replay jobs.", backgroundRecording });

  const symbol = String(job.symbol || "").toUpperCase();
  const interval = String(job.timeframe || "");
  const startMs = Number(job.cursor_ms ?? job.start_ms);
  const endMs = Number(job.end_ms);
  if (!SYMBOL.test(symbol) || !INTERVALS.has(interval) || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    await admin.from("john_replay_jobs").update({
      status: "failed", lease_until: null, lease_token: null,
      last_error: "Invalid replay job parameters.", updated_at: new Date().toISOString()
    }).eq("symbol", job.symbol).eq("timeframe", job.timeframe)
      .eq("model_version", job.model_version).eq("lease_token", job.lease_token);
    return json({ error: "Invalid replay job parameters." }, 400);
  }

  try {
    const url = new URL("https://api.binance.com/api/v3/klines");
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("startTime", String(startMs));
    url.searchParams.set("endTime", String(endMs));
    url.searchParams.set("limit", "1000");
    const response = await fetch(url, { headers: { "accept": "application/json" } });
    if (!response.ok) throw new Error("Market data provider returned HTTP " + response.status);
    const candles = await response.json();
    if (!Array.isArray(candles)) throw new Error("Unexpected candle response.");

    const prior = job.metrics && typeof job.metrics === "object" ? job.metrics : {};
    let baseVolume = Number(prior.baseVolume || 0);
    let quoteVolume = Number(prior.quoteVolume || 0);
    let takerBuyBase = Number(prior.takerBuyBase || 0);
    let takerBuyQuote = Number(prior.takerBuyQuote || 0);
    let upCloseBars = Number(prior.upCloseBars || 0);
    let downCloseBars = Number(prior.downCloseBars || 0);
    let totalTrades = Number(prior.totalTrades || 0);
    let high = Number.isFinite(Number(prior.high)) ? Number(prior.high) : null;
    let low = Number.isFinite(Number(prior.low)) ? Number(prior.low) : null;
    let firstOpen = prior.firstOpen ?? null;
    let lastClose = prior.lastClose ?? null;
    let firstOpenTime = prior.firstOpenTime ?? null;
    let lastCloseTime = prior.lastCloseTime ?? null;

    for (const k of candles) {
      const o = Number(k[1]), h = Number(k[2]), l = Number(k[3]), c = Number(k[4]);
      baseVolume += Number(k[5]);
      quoteVolume += Number(k[7]);
      totalTrades += Number(k[8]);
      takerBuyBase += Number(k[9]);
      takerBuyQuote += Number(k[10]);
      if (c > o) upCloseBars++;
      else if (c < o) downCloseBars++;
      high = high === null ? h : Math.max(high, h);
      low = low === null ? l : Math.min(low, l);
      if (firstOpen === null) {
        firstOpen = o;
        firstOpenTime = Number(k[0]);
      }
      lastClose = c;
      lastCloseTime = Number(k[6]);
    }

    const nextCursor = candles.length ? Number(candles[candles.length - 1][6]) + 1 : startMs;
    const finished = candles.length < 1000 || nextCursor > endMs;
    const metrics = {
      source: "binance_ohlcv_candle_proxy",
      interpretation: "Historical candle aggregates; not complete order flow, not full exchange-wide liquidity, and not a prediction.",
      baseVolume, quoteVolume, takerBuyBase, takerBuyQuote,
      estimatedTakerSellBase: Math.max(0, baseVolume - takerBuyBase),
      estimatedTakerSellQuote: Math.max(0, quoteVolume - takerBuyQuote),
      upCloseBars, downCloseBars, totalTrades, high, low,
      firstOpen, lastClose, firstOpenTime, lastCloseTime,
      barsProcessed: Number(job.candles_processed || 0) + candles.length,
      lastBatchBars: candles.length,
      updatedAt: new Date().toISOString()
    };

    const { data: saved, error: saveError } = await admin.from("john_replay_jobs").update({
      cursor_ms: nextCursor,
      candles_processed: metrics.barsProcessed,
      metrics,
      status: finished ? "complete" : "queued",
      lease_until: null,
      lease_token: null,
      last_error: null,
      updated_at: new Date().toISOString()
    }).eq("symbol", job.symbol)
      .eq("timeframe", job.timeframe)
      .eq("model_version", job.model_version)
      .eq("lease_token", job.lease_token)
      .select("symbol,timeframe,status,candles_processed")
      .maybeSingle();

    if (saveError) throw saveError;
    if (!saved) return json({ error: "Replay lease expired before checkpoint could be saved." }, 409);

    // Publish completed historical aggregates without replacing the live journey/bag fields.
    if (finished) {
      const { data: existingState, error: stateReadError } = await admin
        .from("john_timeframe_states")
        .select("state,last_market_event_at")
        .eq("symbol", job.symbol)
        .eq("timeframe", job.timeframe)
        .eq("model_version", job.model_version)
        .maybeSingle();
      if (stateReadError) throw stateReadError;

      const savedAt = new Date().toISOString();
      const preservedState = existingState?.state && typeof existingState.state === "object"
        ? existingState.state : {};
      const mergedState = {
        ...preservedState,
        savedAt,
        historicalReplay: {
          ...metrics,
          replayFrom: Number(job.start_ms),
          replayTo: endMs,
          completedAt: savedAt,
          source: "binance_ohlcv_candle_proxy"
        }
      };

      const { error: publishError } = await admin
        .from("john_timeframe_states")
        .upsert({
          symbol: job.symbol,
          timeframe: job.timeframe,
          model_version: job.model_version,
          state: mergedState,
          replay_status: "complete",
          replay_source: "candle_proxy",
          replay_from: new Date(Number(job.start_ms)).toISOString(),
          replay_to: new Date(endMs).toISOString(),
          replay_cursor: new Date(nextCursor).toISOString(),
          candles_processed: metrics.barsProcessed,
          last_market_event_at: existingState?.last_market_event_at ?? null,
          last_saved_at: savedAt,
          updated_at: savedAt
        }, { onConflict: "symbol,timeframe,model_version" });
      if (publishError) throw publishError;
    }

    return json({
      status: saved.status,
      symbol: saved.symbol,
      timeframe: saved.timeframe,
      batchBars: candles.length,
      candlesProcessed: saved.candles_processed,
      source: "candle_proxy",
      backgroundRecording,
      note: "This is a historical OHLCV estimate, not actual participant order flow or a live trading signal."
    });
  } catch (error) {
    await admin.from("john_replay_jobs").update({
      status: "queued",
      lease_until: null,
      lease_token: null,
      last_error: String(error?.message || error).slice(0, 500),
      updated_at: new Date().toISOString()
    }).eq("symbol", job.symbol)
      .eq("timeframe", job.timeframe)
      .eq("model_version", job.model_version)
      .eq("lease_token", job.lease_token);
    return json({ error: "Replay batch failed", detail: String(error?.message || error) }, 502);
  }
});
