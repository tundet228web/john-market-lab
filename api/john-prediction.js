const SUPABASE_URL=process.env.SUPABASE_URL;
const SUPABASE_KEY=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY;
const MODEL_VERSION="john-v2";
const TF_MS={"1m":60000,"3m":180000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"2h":7200000,"4h":14400000,"6h":21600000,"8h":28800000,"12h":43200000,"1d":86400000,"3d":259200000,"1w":604800000,"1M":2592000000};
const TIMEFRAMES=new Set(Object.keys(TF_MS));
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
function send(res,status,body){res.status(status).setHeader("Cache-Control","no-store");res.json(body);}
async function db(path,options={}){const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{...options,headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+SUPABASE_KEY,"Content-Type":"application/json",Prefer:options.method==="POST"?"resolution=merge-duplicates,return=representation":"return=representation",...(options.headers||{})}});const t=await r.text();if(!r.ok)throw new Error("Database HTTP "+r.status+": "+t.slice(0,250));return t?JSON.parse(t):null;}
function direction(rows){if(rows.length<8)return 0;const net=rows.at(-1).close-rows[0].open;return Math.abs(net)<1e-12?0:net>0?1:-1;}
function multiTimeframeContext(rows,selectedTf){
 const weights=rows.map(row=>{
  if(row.timeframe===selectedTf)return null;
  const bg=row.state?.backgroundJohn||{},scenario=bg.forwardScenario||{};
  let d=Number(bg.marketContext?.localDirection)||Number(scenario.currentTrend)||0;
  if(!d&&scenario.pressure==="upward_pressure")d=1;
  if(!d&&scenario.pressure==="downward_pressure")d=-1;
  if(!d)return null;
  const duration=TF_MS[row.timeframe]||TF_MS["15m"],selected=TF_MS[selectedTf]||TF_MS["15m"];
  const proximity=1/(1+Math.abs(Math.log(duration/selected)));
  return {timeframe:row.timeframe,direction:Math.sign(d),weight:proximity};
 }).filter(Boolean);
 const total=weights.reduce((s,x)=>s+x.weight,0);
 return {score:total?weights.reduce((s,x)=>s+x.direction*x.weight,0)/total:0,used:weights.length,readings:weights};
}
function buildScenario(rows,symbol,tf,livePrice,oldBg,multiTf={score:0,used:0,readings:[]}){
 const recent=rows.slice(-24);if(recent.length<3)return null;
 const ranges=[];for(let i=1;i<recent.length;i++){const c=recent[i],p=recent[i-1];const tr=Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close));if(tr>0)ranges.push(tr);}
 if(ranges.length<2)return null;
 const atr=ranges.slice(-14).reduce((a,b)=>a+b,0)/Math.min(14,ranges.length);
 const short=recent.slice(-12),previous=recent.slice(-24,-12),dir=direction(short),priorDir=direction(previous);
 const flowRows=short.filter(c=>Number.isFinite(c.takerBuyQuote)&&c.takerBuyQuote!==null&&Number.isFinite(c.quoteVolume)&&c.quoteVolume>0),quote=flowRows.reduce((s,c)=>s+c.quoteVolume,0),buys=flowRows.reduce((s,c)=>s+c.takerBuyQuote,0),flowAvailable=flowRows.length>=Math.min(8,short.length)&&quote>0,buyerShare=flowAvailable?buys/quote:null;
 const momentum=(bars,n)=>{if(bars.length<2)return null;const from=bars[Math.max(0,bars.length-1-n)].close,last=bars.at(-1).close,denom=atr*Math.sqrt(Math.min(n,bars.length-1));return denom>0?clamp((last-from)/denom,-1,1):0;};
 const m3=momentum(recent,3),m8=momentum(recent,8),m16=momentum(recent,16);
 const bodyRows=short.filter(x=>x.high>x.low),bodyScore=bodyRows.length?bodyRows.reduce((s,x)=>s+clamp((x.close-x.open)/(x.high-x.low),-1,1),0)/bodyRows.length:null;
 const hi=Math.max(...recent.map(x=>x.high)),lo=Math.min(...recent.map(x=>x.low)),lastClose=recent.at(-1).close;
 const rangeScore=hi>lo?clamp(((lastClose-lo)/(hi-lo)-.5)*2,-1,1):null;
 const flowScore=flowAvailable?clamp((buyerShare-.5)/.15,-1,1):null;
 const components=[{name:"short_momentum",value:m3,weight:.22},{name:"medium_momentum",value:m8,weight:.22},{name:"longer_momentum",value:m16,weight:.18},{name:"candle_body_pressure",value:bodyScore,weight:.12},{name:"recent_range_position",value:rangeScore,weight:.08},{name:"buyer_flow",value:flowScore,weight:.08},{name:"other_timeframes",value:multiTf.score,weight:multiTf.used? .10:0}];
 const available=components.filter(x=>x.value!==null&&x.weight>0),weightTotal=available.reduce((s,x)=>s+x.weight,0);
 const calculationScore=weightTotal?available.reduce((s,x)=>s+x.value*x.weight,0)/weightTotal:0;
 const bias=calculationScore>.08?"upward_pressure":calculationScore<-.08?"downward_pressure":"mixed_pressure";
 const trendAligned=dir!==0&&priorDir===dir;
 const flowAligned=flowAvailable?(dir===1?buyerShare>=.52:dir===-1?buyerShare<=.48:false):null;
 const price=livePrice>0?livePrice:recent.at(-1).close;
 const horizonBars=3,radius=atr*Math.sqrt(horizonBars)*1.15,drift=calculationScore*atr*.8,center=price+drift;
 const support=Math.min(...recent.slice(0,-1).map(c=>c.low)),resistance=Math.max(...recent.slice(0,-1).map(c=>c.high));
 const createdAt=new Date().toISOString(),validUntil=new Date(Date.now()+(TF_MS[tf]||60000)*horizonBars).toISOString();
 const evidenceScore=Math.round(Math.abs(calculationScore)*100);
 const lastCandle=recent.at(-1),priorVolumes=recent.slice(0,-1).map(c=>Number(c.quoteVolume)||0).filter(v=>v>0).sort((a,b)=>a-b);
 const medianVolume=priorVolumes.length?priorVolumes[Math.floor(priorVolumes.length/2)]:0;
 const volumeMultiple=medianVolume>0?(Number(lastCandle.quoteVolume)||0)/medianVolume:0;
 const pressureDirection=flowAvailable&&buyerShare>=.63&&bodyScore!==null&&bodyScore>=.35&&m3!==null&&m3>.12&&volumeMultiple>=1.3
  ?"heavy_buy":flowAvailable&&buyerShare<=.37&&bodyScore!==null&&bodyScore<=-.35&&m3!==null&&m3<-.12&&volumeMultiple>=1.3
  ?"heavy_sell":null;
 const zoneWidth=atr*.18;
 const pressureAlert=pressureDirection?{
  id:symbol+"|"+tf+"|"+String(lastCandle.closeTime)+"|"+pressureDirection,
  symbol,timeframe:tf,direction:pressureDirection,
  arrivedAt:lastCandle.closeTime,price:Number(lastCandle.close),
  buyerShare,volumeMultiple,
  supportZone:{low:Math.max(0,support-zoneWidth),high:support+zoneWidth,center:support},
  resistanceZone:{low:Math.max(0,resistance-zoneWidth),high:resistance+zoneWidth,center:resistance},
  source:"completed_candle_volume_and_taker_flow_estimate",
  note:"Heavy-pressure estimate from completed candle volume, taker-buy share, candle body and short momentum. It is not a confirmed exchange-wide order-flow event."
 }:null;
 const confidence=Math.abs(calculationScore)>=.55?"stronger calculated evidence":Math.abs(calculationScore)>=.28?"moderate calculated evidence":"weak calculated evidence";
 const scenario={id:symbol+"|"+tf+"|"+Date.now(),symbol,timeframe:tf,createdAt,asOfPrice:price,horizonBars,validUntil,pressure:bias,forecastBias:bias==="upward_pressure"?"upward_tilt":bias==="downward_pressure"?"downward_tilt":"balanced",scenarioMode:bias==="mixed_pressure"?"calculated_balanced_estimate":"calculated_directional_estimate",priorTrend:priorDir,currentTrend:dir,observedBuyerShare:buyerShare,expectedRange:{low:Math.max(0,center-radius),high:Math.max(0,center+radius)},centerEstimate:Math.max(0,center),conditionalScenarios:{continuation:{low:Math.max(0,center-radius*.75),high:Math.max(0,center+radius*.75),condition:"A calculated tilt scenario; direction can change as new completed candles arrive"},counterMove:{low:Math.max(0,price-Math.max(atr,radius*.55)),high:price+Math.max(atr,radius*.55),condition:"An alternative counter-move scenario"},rangeBound:{low:Math.max(0,price-atr*.65),high:price+atr*.65,condition:"A balanced scenario within recent volatility"}},recentSupport:support,recentResistance:resistance,pressureAlert,atrEstimate:atr,evidence:{trendAgreement:trendAligned,flowDataAvailable:flowAvailable,flowCorroboratesTrend:flowAligned,buyerShare,flowCandles:flowRows.length,completedCandles:recent.length,priorTrend:priorDir,currentTrend:dir,calculationScore,momentum3:m3,momentum8:m8,momentum16:m16,candleBodyPressure:bodyScore,rangePosition:rangeScore,otherTimeframeScore:multiTf.score,otherTimeframesUsed:multiTf.used,components:components.map(x=>({...x,contributed:x.value!==null&&x.weight>0}))},evidenceScore,confidenceLabel:confidence,source:"multi_factor_completed_candle_and_cross_timeframe_calculation",status:"SIMULATED FORWARD SCENARIO · EDUCATIONAL ONLY",disclaimer:"Best-estimate simulated scenario calculated from momentum, candle structure, volatility, available buyer-flow data and saved readings from other timeframes. Weak or conflicting evidence produces a balanced estimate. This is not a trade instruction or a guaranteed outcome.",takeProfitReference:null,stopLossReference:null,invalidationReference:null};
 const history=Array.isArray(oldBg.forwardScenarioHistory)?oldBg.forwardScenarioHistory:[];
 const lastClosed=recent.at(-1);
 for(const old of history){if(!old.evaluatedAt&&Date.parse(lastClosed.closeTime)>=Date.parse(old.validUntil)){const actual=lastClosed.close,lo=Number(old.expectedRange?.low),hi=Number(old.expectedRange?.high),mid=Number(old.centerEstimate);old.evaluatedAt=lastClosed.closeTime;old.outcome={observedClose:actual,withinExpectedRange:actual>=lo&&actual<=hi,absoluteCenterError:Number.isFinite(mid)?Math.abs(actual-mid):null,centerErrorPercent:mid>0?Math.abs(actual-mid)/mid*100:null};}}
 const nextHistory=history.slice(-119).concat([scenario]).slice(-120),evaluated=nextHistory.filter(x=>x.outcome).slice(-30);
 const evaluation={evaluatedCount:evaluated.length,withinRangeCount:evaluated.filter(x=>x.outcome.withinExpectedRange).length,rangeContainmentRate:evaluated.length?evaluated.filter(x=>x.outcome.withinExpectedRange).length/evaluated.length:null,lastEvaluatedAt:evaluated.at(-1)?.evaluatedAt||null,source:"later_completed_candle_outcome"};
 return {scenario,history:nextHistory,evaluation};
}
async function fetchMarketData(symbol,tf){
 const errors=[],now=Date.now();
 const binanceHosts=["https://api.binance.com","https://data-api.binance.vision"];
 for(const host of binanceHosts){
  try{
   const url=new URL(host+"/api/v3/klines");url.searchParams.set("symbol",symbol);url.searchParams.set("interval",tf);url.searchParams.set("limit","180");
   const response=await fetch(url);if(!response.ok)throw new Error("HTTP "+response.status);
   const raw=await response.json();if(!Array.isArray(raw))throw new Error("Unexpected candle response");
   const rows=raw.filter(k=>Number(k[6])<now).map(k=>({openTime:Number(k[0]),closeTime:new Date(Number(k[6])).toISOString(),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),quoteVolume:Number(k[7])||0,takerBuyQuote:Number(k[10])||0}));
   if(rows.length>=3)return {rows,source:host.includes("vision")?"binance_data_api":"binance_api",livePrice:await fetchLivePrice(symbol)};
   throw new Error("Only "+rows.length+" completed candles");
  }catch(error){errors.push(host+": "+error.message);}
 }
 try{
  const intervals={"1m":"1","3m":"3","5m":"5","15m":"15","30m":"30","1h":"60","2h":"120","4h":"240","6h":"360","8h":"240","12h":"720","1d":"D","3d":"D","1w":"W","1M":"M"};
  const interval=intervals[tf];if(!interval)throw new Error("Unsupported Bybit timeframe "+tf);
  const url=new URL("https://api.bybit.com/v5/market/kline");url.searchParams.set("category","spot");url.searchParams.set("symbol",symbol);url.searchParams.set("interval",interval);url.searchParams.set("limit","1000");
  const response=await fetch(url);if(!response.ok)throw new Error("HTTP "+response.status);
  const data=await response.json();if(data.retCode!==0||!Array.isArray(data.result?.list))throw new Error(data.retMsg||"No candle data");
  let bars=data.result.list.map(k=>({openTime:Number(k[0]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),quoteVolume:Number(k[6])||0,takerBuyQuote:null}));
  bars.sort((a,b)=>a.openTime-b.openTime);
  if(tf==="8h"||tf==="3d"){
   const duration=TF_MS[tf],groups=new Map();
   for(const bar of bars){const bucket=Math.floor(bar.openTime/duration)*duration;const prior=groups.get(bucket);if(!prior)groups.set(bucket,{...bar,openTime:bucket});else{prior.high=Math.max(prior.high,bar.high);prior.low=Math.min(prior.low,bar.low);prior.close=bar.close;prior.quoteVolume+=bar.quoteVolume;}}
   bars=[...groups.values()].sort((a,b)=>a.openTime-b.openTime);
  }
  const rows=bars.map(bar=>{const end=tf==="1M"?Date.UTC(new Date(bar.openTime).getUTCFullYear(),new Date(bar.openTime).getUTCMonth()+1,1)-1:bar.openTime+TF_MS[tf]-1;return {...bar,closeTime:new Date(end).toISOString()};}).filter(bar=>Date.parse(bar.closeTime)<now);
  if(rows.length<3)throw new Error("Only "+rows.length+" completed candles");
  return {rows,source:"bybit_spot_fallback",livePrice:await fetchLivePrice(symbol)};
 }catch(error){errors.push("Bybit: "+error.message);}
 throw new Error("All market candle feeds failed. "+errors.join(" | ").slice(0,220));
}
async function fetchLivePrice(symbol){
 const urls=["https://api.binance.com/api/v3/ticker/price?symbol="+encodeURIComponent(symbol),"https://data-api.binance.vision/api/v3/ticker/price?symbol="+encodeURIComponent(symbol)];
 for(const url of urls){try{const response=await fetch(url);if(response.ok){const data=await response.json();if(Number(data.price)>0)return Number(data.price);}}catch{}}
 try{const response=await fetch("https://api.bybit.com/v5/market/tickers?category=spot&symbol="+encodeURIComponent(symbol));if(response.ok){const data=await response.json(),price=Number(data.result?.list?.[0]?.lastPrice);if(data.retCode===0&&price>0)return price;}}catch{}
 return 0;
}
module.exports=async(req,res)=>{
 if(req.method!=="POST")return send(res,405,{error:"POST required"});
 if(!SUPABASE_URL||!SUPABASE_KEY)return send(res,503,{error:"Server database credentials are not configured."});
 const body=req.body||{},symbol=String(body.symbol||"BTCUSDT").toUpperCase(),tf=String(body.timeframe||"15m");
 if(!/^[A-Z0-9]{5,20}$/.test(symbol)||!TIMEFRAMES.has(tf))return send(res,400,{error:"Invalid symbol or timeframe."});
 try{
  const market=await fetchMarketData(symbol,tf),rows=market.rows;
  if(rows.length<3)return send(res,422,{error:"Not enough completed candles: at least 3 valid closed candles are required even for a neutral fallback scenario.",detail:"The market feed returned only "+rows.length+" completed candles for "+tf+"."});
  const live=market.livePrice||rows.at(-1).close;
  const existing=await db("john_timeframe_states?select=timeframe,state,replay_status,replay_source,candles_processed&symbol=eq."+encodeURIComponent(symbol)+"&model_version=eq."+MODEL_VERSION+"&limit=15");
  const row=existing.find(x=>x.timeframe===tf)||{},saved=row.state||{},bg=saved.backgroundJohn||{},multiTf=multiTimeframeContext(existing,tf);
  const built=buildScenario(rows,symbol,tf,live,bg,multiTf);if(!built)return send(res,422,{error:"Could not calculate a scenario from the available candle history."});
  built.scenario.marketDataSource=market.source;built.scenario.source="completed_market_candles_plus_live_price_snapshot";
  const nextBg={...bg,forwardScenario:built.scenario,forwardScenarioHistory:built.history,forwardScenarioEvaluation:built.evaluation,forwardScenarioGeneratedAt:built.scenario.createdAt,forwardScenarioCadenceMinutes:10};
  const nextState={...saved,backgroundJohn:nextBg};
  const savedRows=await db("john_timeframe_states?on_conflict=symbol,timeframe,model_version",{method:"POST",body:JSON.stringify({symbol,timeframe:tf,model_version:MODEL_VERSION,state:nextState,replay_status:row.replay_status||"not_started",replay_source:row.replay_source||"live_only",candles_processed:row.candles_processed||0,last_market_event_at:rows.at(-1).closeTime,last_saved_at:new Date().toISOString(),updated_at:new Date().toISOString()})});
  return send(res,200,{generated:true,mode:"multi_factor_forward_estimate",timeframesConsulted:multiTf.used+1,otherTimeframeContext:{score:multiTf.score,readings:multiTf.readings},state:{symbol,timeframe:tf,state:nextState},scenario:built.scenario,evaluation:built.evaluation});
 }catch(e){return send(res,502,{error:"Could not generate a fresh forward prediction.",detail:String(e.message||e).slice(0,250)});}
};