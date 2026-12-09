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
    startPrice:swing[0].open,targetPrice:direction===1?Math.max(...candles.slice(-40).map(c=>c.high)):Math.min(...candles.slice(-40).map(c=>c.low)),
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
function processBackgroundCandle(bg,candle,history,parentDirection) {
  const closeMs=Date.parse(candle.closeTime);
  const previous=bg.lastClose;
  const zones=backgroundZones(history);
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
        startPrice:candle.open,targetPrice:direction===1?zones.supply:zones.demand,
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
    if(movedToward)addCappedDelivery(j,opposing,candle.closeTime);
    else j.returnNotional=(Number(j.returnNotional)||0)+opposing;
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
    const reached=j.direction===1?candle.close>=j.targetPrice:candle.close<=j.targetPrice;
    j.destinationReached=!!j.destinationReached||reached;
    // A full bag may finish either by reaching its destination or by a
    // confirmed structure reversal. Without this second exit, a full bag can
    // remain locked forever when price turns before touching the target.
    const reversalConfirmed=full&&reversalStructure(history,-j.direction);
    j.reversalConfirmed=!!j.reversalConfirmed||!!reversalConfirmed;
    if(full&&!j.capacityReachedAt)j.capacityReachedAt=candle.closeTime;
    j.status=j.destinationReached&&!full?"DESTINATION · INVENTORY REMAINING":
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
      bg.events=(bg.events||[]).concat([{type:"journey_completed",at:candle.closeTime,reason:j.completionReason,source:"candle_proxy"}]).slice(-100);
    }
  }
  if(bg.nextBag&&(!j||j.completed||(Number(j.capacity)>0&&Number(j.occupancy)>=Number(j.capacity)*.999))&&closeMs>=Number(bg.nextBag.startedAt||0)) {
    const nb=bg.nextBag,quote=Math.max(0,Number(candle.quoteVolume)||0);
    const buy=clamp(Number(candle.takerBuyQuote)||0,0,quote);
    const aligned=nb.direction===1?buy:quote-buy;
    const zone=nb.collectionZone;
    // OHLCV cannot isolate exact trades inside a zone. Count a candle only when
    // its entire high-low range is inside the collection zone (conservative proxy).
    const candleInside=!!zone&&candle.low>=Number(zone.low)&&candle.high<=Number(zone.high);
    const fixedCapacity=Math.max(0,Number(nb.capacity)||0);
    if(candleInside&&aligned>0&&Number(nb.raw)<fixedCapacity) {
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
    const reversal=reversalStructure(history,nb.direction)&&nb.raw>0;
    nb.reversalConfirmed=!!nb.reversalConfirmed||!!reversal;
    nb.status=!zone?"WAITING FOR COLLECTION ZONE":reversal?"REVERSAL CONFIRMED · FINALIZING BAG":"COLLECTING · CAPACITY GROWS UNTIL REVERSAL";
    if(nb.reversalConfirmed&&zones&&bg.journey?.completed) {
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
        targetPrice:nb.targetPrice||(nb.direction===1?zones.supply:zones.demand),
        startedAt:closeMs,swingStartTime:nb.collectionZone?.startTime||nb.startedAt,
        capacityReachedAt:null,completed:false,destinationReached:false,
        occupancyHistory:[{at:candle.closeTime,occupancy:accumulated,capacity,
          increment:accumulated,percent:capacity>0?accumulated/capacity*100:0,
          source:"reversal_zone_accumulation"}],
        status:"ACTIVE SWING · ACCUMULATED AMOUNT + REMAINING CAPACITY",
        source:"background_candle_proxy",promotedFromNextBag:true,
        swingAccumulated:accumulated,additionalSwingCapacity:Math.max(0,additionalCapacity),
        finalizedCollection:{amount:accumulated,at:candle.closeTime,reason:"confirmed_market_reversal",contributions:nb.contributions||[]}};
      bg.events=(bg.events||[]).concat([{type:"next_bag_promoted",at:candle.closeTime,capacity,reversalConfirmed:true,source:"candle_proxy"}]).slice(-100);
      bg.nextBag=null;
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
      if(bg.journey?.status==="FRESH BAG · $0 COLLECTED"&&!bg.swingSeedVersion){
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
        processBackgroundCandle(bg,candle,history,parentDirection);
        processed++;
      }
      if(firstInitialization)bg.replaySeeded=true;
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
